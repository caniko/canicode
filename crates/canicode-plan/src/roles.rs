use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

use regex::Regex;

use crate::grammar::{
    CatalogModel, DiagnosticSeverity, ModelHint, ModelRoleAssignment, ModelRoleId, ModelSelection,
    ParseDiagnostic, ParseDiagnosticCode, PlanDocument, ProviderOptionDescriptor,
    ProviderOptionRole, ProviderOptionSelection, ProviderOptionSelectionValue,
    RoleAssignmentSource, Routes, RoutingContext, ThreadKind, ThreadNode, ThreadRoute,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RoleSide {
    Run,
    Review,
}

impl RoleSide {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Run => "run",
            Self::Review => "review",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuiltInRoleDefinition {
    pub id: &'static str,
    pub side: RoleSide,
    pub preferred_effort: &'static str,
}

pub const BUILT_IN_ROLES: [BuiltInRoleDefinition; 6] = [
    BuiltInRoleDefinition {
        id: "contract_architect",
        side: RoleSide::Run,
        preferred_effort: "xhigh",
    },
    BuiltInRoleDefinition {
        id: "worker_standard",
        side: RoleSide::Run,
        preferred_effort: "high",
    },
    BuiltInRoleDefinition {
        id: "worker_complex",
        side: RoleSide::Run,
        preferred_effort: "xhigh",
    },
    BuiltInRoleDefinition {
        id: "integrator",
        side: RoleSide::Run,
        preferred_effort: "xhigh",
    },
    BuiltInRoleDefinition {
        id: "reviewer_standard",
        side: RoleSide::Review,
        preferred_effort: "high",
    },
    BuiltInRoleDefinition {
        id: "reviewer_adversarial",
        side: RoleSide::Review,
        preferred_effort: "xhigh",
    },
];

fn built_in_definition(role: &str) -> Option<&'static BuiltInRoleDefinition> {
    BUILT_IN_ROLES.iter().find(|def| def.id == role)
}

pub fn infer_role_from_parts(
    kind: ThreadKind,
    explicit_role: Option<&str>,
    hint: Option<&ModelHint>,
    side: RoleSide,
) -> ModelRoleId {
    if let Some(role) = explicit_role.filter(|r| !r.is_empty()) {
        return role.to_string();
    }
    if let Some(role) = hint.and_then(|h| h.role.as_deref()) {
        return role.to_string();
    }
    let extra = hint_effort(hint).as_deref() == Some("xhigh");
    match side {
        RoleSide::Review => {
            if extra {
                "reviewer_adversarial".to_string()
            } else {
                "reviewer_standard".to_string()
            }
        }
        RoleSide::Run => match kind {
            ThreadKind::Contract => "contract_architect".to_string(),
            ThreadKind::Micro => {
                if extra {
                    "worker_complex".to_string()
                } else {
                    "worker_standard".to_string()
                }
            }
            ThreadKind::Merge | ThreadKind::Gate => "integrator".to_string(),
        },
    }
}

pub fn infer_role_from_thread(thread: &ThreadNode, side: RoleSide) -> ModelRoleId {
    match side {
        RoleSide::Run => infer_role_from_parts(
            thread.kind,
            (!thread.run_role.is_empty()).then_some(thread.run_role.as_str()),
            thread.run_hint.as_ref(),
            side,
        ),
        RoleSide::Review => infer_role_from_parts(
            thread.kind,
            (!thread.review_role.is_empty()).then_some(thread.review_role.as_str()),
            thread.review_hint.as_ref(),
            side,
        ),
    }
}

fn is_word_or_hyphen(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_followed_by_ws_digit(rest: &str) -> bool {
    let mut chars = rest.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_whitespace() {
        return false;
    }
    for ch in chars {
        if ch.is_whitespace() {
            continue;
        }
        return ch.is_ascii_digit();
    }
    false
}

/// Matches JS `/(?<![\w-])(?:off|auto|minimal|low|medium|high|xhigh|max(?!\s+\d))(?![\w-])/i`.
pub(crate) fn tier(text: &str) -> Option<String> {
    const TOKENS: [&str; 8] = [
        "off", "auto", "minimal", "low", "medium", "high", "xhigh", "max",
    ];
    let bytes = text.as_bytes();
    let len = bytes.len();
    for i in 0..len {
        if i > 0 && is_word_or_hyphen(bytes[i - 1]) {
            continue;
        }
        for &tok in &TOKENS {
            let end = i + tok.len();
            if end > len {
                continue;
            }
            if !text.is_char_boundary(i) || !text.is_char_boundary(end) {
                continue;
            }
            if !text[i..end].eq_ignore_ascii_case(tok) {
                continue;
            }
            if end < len && is_word_or_hyphen(bytes[end]) {
                continue;
            }
            if tok == "max" && is_followed_by_ws_digit(&text[end..]) {
                continue;
            }
            return Some(tok.to_string());
        }
    }
    None
}

fn hint_effort(hint: Option<&ModelHint>) -> Option<String> {
    let hint = hint?;
    hint.effort.clone().or_else(|| tier(&hint.raw))
}

fn strip_negated_review_clauses(section: &str) -> String {
    static NEG_START: OnceLock<Regex> = OnceLock::new();
    let re = NEG_START.get_or_init(|| {
        Regex::new(r"(?im)(?-u:\b)(?:do not|don['’]t|never)\s+(?:use|inherit|run)(?-u:\b)")
            .expect("valid regex")
    });
    let mut out = String::with_capacity(section.len());
    let mut cursor = 0usize;
    while let Some(m) = re.find_at(section, cursor) {
        out.push_str(&section[cursor..m.start()]);
        let tail = &section[m.end()..];
        let mut advance = tail.len();
        let mut iter = tail.char_indices().peekable();
        while let Some((idx, ch)) = iter.next() {
            if ch == ';' || ch == ',' || ch == '\n' {
                advance = idx + ch.len_utf8();
                break;
            }
            if ch == '.' {
                let next_is_ws_or_eof = iter.peek().is_none_or(|&(_, next)| next.is_whitespace());
                if next_is_ws_or_eof {
                    advance = idx + 1;
                    break;
                }
            }
        }
        cursor = m.end() + advance;
    }
    out.push_str(&section[cursor..]);
    out
}

fn normalize_js_line_terminators(input: &str) -> std::borrow::Cow<'_, str> {
    if !input.contains(['\r', '\u{2028}', '\u{2029}']) {
        return std::borrow::Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\u{2028}' | '\u{2029}' => out.push('\n'),
            _ => out.push(ch),
        }
    }
    std::borrow::Cow::Owned(out)
}

fn prompt_review_tier(prompt: &str) -> Option<String> {
    static HEADING_RE: OnceLock<Regex> = OnceLock::new();
    static BACKTICK_RE: OnceLock<Regex> = OnceLock::new();

    let normalized_prompt = normalize_js_line_terminators(prompt);
    let heading_re = HEADING_RE.get_or_init(|| {
        Regex::new(r"(?im)^[ \t>*_`-]*(?:(#{1,6})[ \t*_`-]*)?End-of-Cycle Review(?-u:\b)")
            .expect("valid regex")
    });
    let caps = heading_re.captures(&normalized_prompt)?;
    let full = caps.get(0)?;
    let body = &normalized_prompt[full.end()..];
    let depth = caps.get(1).map_or(1, |m| m.as_str().len());
    let end_re = Regex::new(&format!(r"(?m)^[ \t]*#{{1,{depth}}}[ \t]")).expect("valid regex");
    let section = match end_re.find(body) {
        Some(m) => &body[..m.start()],
        None => body,
    };
    let instructions = strip_negated_review_clauses(section);
    let tick_re = BACKTICK_RE.get_or_init(|| Regex::new(r"`[^`\n]+`").expect("valid regex"));
    for m in tick_re.find_iter(&instructions) {
        let spec = m.as_str();
        if !spec.chars().any(char::is_whitespace) {
            continue;
        }
        if let Some(effort) = tier(spec) {
            return Some(effort);
        }
    }
    tier(&instructions)
}

fn reasoning_option(model: &CatalogModel) -> Option<&ProviderOptionDescriptor> {
    let mut conventional: Option<&ProviderOptionDescriptor> = None;
    for option in &model.option_descriptors {
        let ProviderOptionDescriptor::Select { id, role, .. } = option else {
            continue;
        };
        if *role == Some(ProviderOptionRole::Mode) {
            continue;
        }
        if let Some(expected_id) = model.option_id.as_deref() {
            if id == expected_id {
                return Some(option);
            }
            continue;
        }
        if *role == Some(ProviderOptionRole::Reasoning) {
            return Some(option);
        }
        if matches!(id.as_str(), "thinking" | "effort" | "reasoningEffort") {
            conventional = Some(option);
        }
    }
    conventional
}

fn selection_with_effort(
    model: &CatalogModel,
    option_id: &str,
    effort: &str,
    project: Option<&ModelSelection>,
) -> ModelSelection {
    let mut options: Vec<ProviderOptionSelection> = Vec::new();
    let has_project_opts = project
        .and_then(|p| p.options.as_ref())
        .is_some_and(|o| !o.is_empty());
    let has_default_opts = model
        .default_options
        .as_ref()
        .is_some_and(|o| !o.is_empty());

    if has_project_opts || has_default_opts {
        for descriptor in &model.option_descriptors {
            if descriptor.id() == option_id {
                continue;
            }
            let entry = project
                .and_then(|p| p.options.as_ref())
                .and_then(|opts| opts.iter().find(|e| e.id == descriptor.id()))
                .or_else(|| {
                    model
                        .default_options
                        .as_ref()
                        .and_then(|opts| opts.iter().find(|e| e.id == descriptor.id()))
                });
            let Some(entry) = entry else {
                continue;
            };
            let supported = match descriptor {
                ProviderOptionDescriptor::Boolean { .. } => {
                    matches!(entry.value, ProviderOptionSelectionValue::Boolean(_))
                }
                ProviderOptionDescriptor::Select { options: choices, .. } => match &entry.value {
                    ProviderOptionSelectionValue::String(val) => {
                        choices.iter().any(|choice| choice.id == *val)
                    }
                    ProviderOptionSelectionValue::Boolean(_) => false,
                },
            };
            if supported {
                options.push(entry.clone());
            }
        }
    }
    options.push(ProviderOptionSelection {
        id: option_id.to_string(),
        value: ProviderOptionSelectionValue::String(effort.to_string()),
    });
    ModelSelection::new(model.instance_id.clone(), model.model.clone(), options)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedRoutes {
    pub routes: Routes,
    pub diagnostics: Vec<ParseDiagnostic>,
}

pub fn resolve_routes(document: &PlanDocument, context: &RoutingContext) -> ResolvedRoutes {
    let mut routes: Routes = BTreeMap::new();
    let mut diagnostics: Vec<ParseDiagnostic> = Vec::new();
    let mut custom_sides: HashMap<ModelRoleId, RoleSide> = HashMap::new();
    let overrides: HashMap<&str, &[String; 3]> = document
        .roles
        .iter()
        .map(|entry| (entry.role.as_str(), &entry.pin))
        .collect();
    let defaults: HashMap<&str, &[String; 3]> = context
        .defaults
        .iter()
        .map(|entry| (entry.role.as_str(), &entry.pin))
        .collect();

    for (index, thread) in document.threads.iter().enumerate() {
        let source = &document.source_map.threads[index];
        let before = diagnostics.len();
        let (run, review) = {
        let mut push_error =
            |code: ParseDiagnosticCode, field: &str, message: String, fix: String| {
                let span = if field == "prompt" {
                    source.prompt
                } else {
                    source
                        .fields
                        .get(field)
                        .copied()
                        .unwrap_or(source.metadata)
                };
                diagnostics.push(ParseDiagnostic {
                    code,
                    severity: DiagnosticSeverity::Error,
                    line: span.line,
                    column: 1,
                    thread_id: Some(thread.id.clone()),
                    related_ids: None,
                    field: Some(field.to_string()),
                    message,
                    fix,
                });
            };

        if !thread.review_fresh {
            push_error(
                ParseDiagnosticCode::Fresh,
                "reviewFresh",
                "Review requires a fresh context.".to_string(),
                "Set reviewFresh to true.".to_string(),
            );
        }
        let review_effort = hint_effort(thread.review_hint.as_ref());
        let header = review_effort
            .as_deref()
            .or_else(|| thread.review_model.as_ref().map(|p| p[2].as_str()));
        let requested = header.and_then(|_| prompt_review_tier(&thread.prompt));
        if let (Some(req), Some(hdr)) = (requested.as_deref(), header)
            && req != hdr
        {
            push_error(
                ParseDiagnosticCode::Role,
                "prompt",
                format!(
                    "End-of-Cycle Review requests {req}, but Review Subagent Model specifies {hdr}."
                ),
                "Use the same review tier in the header and prompt.".to_string(),
            );
        }

        let mut resolve_side =
            |side: RoleSide, requested_effort: Option<&str>| -> Option<ModelRoleAssignment> {
                let role = infer_role_from_thread(thread, side);
                let definition = built_in_definition(&role);
                let assigned_side = definition
                    .map(|d| d.side)
                    .or_else(|| custom_sides.get(&role).copied());
                if let Some(prev) = assigned_side
                    && prev != side
                {
                    push_error(
                        ParseDiagnosticCode::Role,
                        match side {
                            RoleSide::Run => "runRole",
                            RoleSide::Review => "reviewRole",
                        },
                        format!(
                            "{role} is a {} role, not a {} role.",
                            prev.as_str(),
                            side.as_str()
                        ),
                        format!("Use a separate role ID for {}.", side.as_str()),
                    );
                    return None;
                }
                if assigned_side.is_none() {
                    custom_sides.insert(role.clone(), side);
                }

                let field = match side {
                    RoleSide::Run => "runModel",
                    RoleSide::Review => "reviewModel",
                };
                let explicit = match side {
                    RoleSide::Run => thread.run_model.as_ref(),
                    RoleSide::Review => thread.review_model.as_ref(),
                };
                let override_pin = overrides.get(role.as_str()).copied();
                let pin = explicit
                    .or(override_pin)
                    .or_else(|| defaults.get(role.as_str()).copied());

                if pin.is_none()
                    && let Some(missing) = context
                        .unavailable_roles
                        .as_ref()
                        .and_then(|list| list.iter().find(|saved| saved.role == role))
                {
                    push_error(
                        ParseDiagnosticCode::Role,
                        field,
                        format!(
                            "The saved model for {role} at {} is unavailable.",
                            missing.effort
                        ),
                        "Remap this role explicitly.".to_string(),
                    );
                    return None;
                }

                let project = if pin.is_some() {
                    None
                } else {
                    context.project_default.as_ref()
                };
                let instance_id = pin
                    .map(|p| p[0].as_str())
                    .or_else(|| project.map(|p| p.instance_id.as_str()));
                let slug = pin
                    .map(|p| p[1].as_str())
                    .or_else(|| project.map(|p| p.model.as_str()));
                let preferred = definition.map(|d| d.preferred_effort);
                let effort = pin
                    .map(|p| p[2].as_str())
                    .or(requested_effort)
                    .or(preferred);

                let model = match (instance_id, slug) {
                    (Some(inst), Some(s)) => context
                        .catalog
                        .iter()
                        .find(|m| m.instance_id == inst && m.model == s),
                    _ => None,
                };
                let Some(model) = model else {
                    let message = match (instance_id, slug) {
                        (Some(inst), Some(s)) => format!("{inst} does not advertise {s}."),
                        (None, Some(s)) => format!("undefined does not advertise {s}."),
                        _ => format!("No model is configured for {role}."),
                    };
                    push_error(
                        ParseDiagnosticCode::Role,
                        field,
                        message,
                        format!("Pin {role} to an available provider instance and exact model ID."),
                    );
                    return None;
                };

                if explicit.is_none()
                    && let Some(req) = requested_effort
                    && effort != Some(req)
                {
                    let eff_display = effort.unwrap_or("undefined");
                    push_error(
                        ParseDiagnosticCode::Effort,
                        field,
                        format!(
                            "{role} is configured for {eff_display}, but the thread requests {req}."
                        ),
                        format!(
                            "Pin {role} to a model and effort matching the thread's {} tier.",
                            side.as_str()
                        ),
                    );
                    return None;
                }

                let option = reasoning_option(model);
                let allowed = match side {
                    RoleSide::Review => model.review_efforts.as_deref(),
                    RoleSide::Run => model.efforts.as_deref(),
                };
                let option_supports = match (option, effort) {
                    (Some(ProviderOptionDescriptor::Select { options, .. }), Some(eff)) => {
                        options.iter().any(|choice| choice.id == eff)
                    }
                    _ => false,
                };
                let allowed_ok = match (allowed, effort) {
                    (Some(list), Some(eff)) => list.iter().any(|item| item == eff),
                    (None, _) => true,
                    (Some(_), None) => false,
                };
                if effort.is_none()
                    || (context.policy_required.unwrap_or(false) && effort == Some("auto"))
                    || !allowed_ok
                    || !option_supports
                {
                    let eff_text = effort.unwrap_or("an unspecified effort");
                    push_error(
                        ParseDiagnosticCode::Effort,
                        field,
                        format!("{} cannot use {eff_text} for {role}.", model.model),
                        "Choose a policy-allowed reasoning choice ID advertised by this model."
                            .to_string(),
                    );
                    return None;
                }

                let effort_str = effort.expect("checked above");
                let option_id = option.expect("checked above").id();
                Some(ModelRoleAssignment {
                    role,
                    source: if explicit.is_some() {
                        RoleAssignmentSource::Thread
                    } else if override_pin.is_some() {
                        RoleAssignmentSource::Plan
                    } else {
                        RoleAssignmentSource::Workspace
                    },
                    selection: selection_with_effort(model, option_id, effort_str, project),
                    effort: effort_str.to_string(),
                    fresh_context: true,
                })
            };

        let run_effort = hint_effort(thread.run_hint.as_ref());
        let run = resolve_side(RoleSide::Run, run_effort.as_deref());
        let review = resolve_side(RoleSide::Review, review_effort.as_deref());
            (run, review)
        };
        if let (Some(run), Some(review)) = (run, review)
            && diagnostics.len() == before
        {
            routes.insert(
                thread.id.clone(),
                ThreadRoute {
                    run,
                    review,
                    run_why: thread.run_why.clone(),
                    review_why: thread.review_why.clone(),
                },
            );
        }
    }

    ResolvedRoutes {
        routes,
        diagnostics,
    }
}
