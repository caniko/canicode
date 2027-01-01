use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::LazyLock;

use canicode_protocol::execution_plans::{
    DeclaredPhase, ExternalGateKind, ExternalGateSpec, RepoAccessMode, RepoScopedPath,
    RepositoryBinding,
};
use regex::Regex;

use super::report_diagnostic;
use crate::grammar::{
    Line, ParseDiagnostic, ParseDiagnosticCode, PlanThreadId, SourceSpan, ThreadNode, list,
    thread_id, unquote,
};

/// Additional declarations not present in the single-workspace plan document.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PlanHeaders {
    pub declared_phases: Vec<DeclaredPhase>,
    pub repositories: Vec<RepositoryBinding>,
    pub external_gates: Vec<ExternalGateSpec>,
    pub qualified_owned_files: BTreeMap<PlanThreadId, Vec<RepoScopedPath>>,
    pub phase_spans: BTreeMap<String, SourceSpan>,
    pub repository_spans: BTreeMap<String, SourceSpan>,
    pub gate_spans: BTreeMap<String, Vec<SourceSpan>>,
}

pub(super) fn thread_header(text: &str) -> Option<(&str, &str)> {
    static THREAD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)^((?:Thread|Subsystem\s+Integration)\s+`?[^\s:*`—–]+`?|",
            r"Final\s+Thread|Final-Gate|T?0-Delta|(?:T|SI?)?[0-9]+[A-Z]?|`[^`]+`)",
            r"(?:\s*\*\*)?\s*(?::|[—–]|\s-\s)\s*(?:\*\*)?(.*)$",
        ))
        .expect("valid thread header")
    });
    let (_, body) = heading(text)?;
    let caps = THREAD.captures(body)?;
    Some((caps.get(1)?.as_str(), caps.get(2)?.as_str().trim()))
}

// A numeric slot with no unsuffixed declaration denotes its split threads in ID order.
pub(super) struct SplitIds<'a> {
    ids: &'a HashMap<PlanThreadId, usize>,
    parts: BTreeMap<String, BTreeSet<&'a str>>,
}

impl<'a> SplitIds<'a> {
    pub fn from_ids(ids: &'a HashMap<PlanThreadId, usize>) -> Self {
        let mut parts = BTreeMap::<_, BTreeSet<_>>::new();
        for id in ids.keys() {
            if let Some(base) = id.strip_suffix(|c: char| c.is_ascii_alphabetic())
                && base.ends_with(|c: char| c.is_ascii_digit())
                && let Some(base) = thread_id(base)
                && !ids.contains_key(&base)
            {
                parts.entry(base).or_default().insert(id.as_str());
            }
        }
        Self { ids, parts }
    }

    fn resolve(&self, id: String) -> String {
        // Legacy “Subsystem Integration 1” was referenced as S1 as well as SI1.
        if !self.ids.contains_key(&id)
            && let Some(n) = id.strip_prefix('S')
            && n.starts_with(|c: char| c.is_ascii_digit())
            && let Some((declared, _)) = self.ids.get_key_value(&format!("SI{n}"))
        {
            return declared.clone();
        }
        id
    }

    pub fn expand(
        &self,
        item: &str,
        out: &mut Vec<PlanThreadId>,
        limit: usize,
    ) -> Result<(), ParseDiagnosticCode> {
        use ParseDiagnosticCode::{Dependency, Limit};
        let mut push = |id| {
            if out.len() >= limit {
                return Err(Limit);
            }
            out.push(id);
            Ok(())
        };
        // A declared hyphenated name wins over the ASCII range shorthand.
        if self.ids.contains_key(item) {
            return push(item.to_owned());
        }
        if let Some(id) = thread_id(item)
            && (!id.contains('-') || self.ids.contains_key(&id))
        {
            return push(self.resolve(id));
        }
        let (left, right) = item.split_once(['–', '-']).ok_or(Dependency)?;
        let left = left.trim().trim_matches('`');
        let right = right.trim().trim_matches('`');
        let start = thread_id(left).ok_or(Dependency)?;
        let end = thread_id(right).ok_or(Dependency)?;
        let prefix = ["SI", "S", "T"].into_iter().find(|p| start.starts_with(p)).unwrap_or("");
        let a = start.strip_prefix(prefix).ok_or(Dependency)?;
        let b = end.strip_prefix(prefix).ok_or(Dependency)?;
        if let (Ok(first), Ok(last)) = (a.parse::<u32>(), b.parse::<u32>()) {
            if first > last {
                return Err(Dependency);
            }
            let numeric = left.bytes().chain(right.bytes()).all(|b| b.is_ascii_digit());
            for n in first..=last {
                let id = format!("{prefix}{n}");
                // Resolve each slot like a standalone dependency, even in mixed v1 ranges.
                if numeric && let Some(literal) = id.strip_prefix('T')
                    && self.ids.contains_key(literal)
                {
                    push(literal.to_owned())?;
                    continue;
                }
                if let Some(parts) = self.parts.get(&id) {
                    for part in parts {
                        push((*part).to_owned())?;
                    }
                } else {
                    push(self.resolve(id))?;
                }
            }
        } else {
            let (base, first) = suffix(&start).ok_or(Dependency)?;
            let (other, last) = suffix(&end).ok_or(Dependency)?;
            if base != other || first > last || first.is_ascii_uppercase() != last.is_ascii_uppercase() {
                return Err(Dependency);
            }
            for letter in first..=last {
                push(self.resolve(format!("{base}{}", char::from(letter))))?;
            }
        }
        Ok(())
    }
}

fn suffix(id: &str) -> Option<(&str, u8)> {
    let letter = *id.as_bytes().last()?;
    let base = id.strip_suffix(char::from(letter))?;
    (letter.is_ascii_alphabetic() && base.ends_with(|c: char| c.is_ascii_digit()))
        .then_some((base, letter))
}

fn heading(text: &str) -> Option<(usize, &str)> {
    let rest = text.trim_start_matches('#');
    let depth = text.len() - rest.len();
    if (depth == 0 && !text.starts_with("**"))
        || depth > 6
        || (depth > 0 && !rest.starts_with(char::is_whitespace))
    {
        return None;
    }
    let mut body = rest.trim();
    let without_hashes = body.trim_end_matches('#');
    if depth > 0 && without_hashes.ends_with(char::is_whitespace) {
        body = without_hashes.trim_end();
    }
    Some((depth, body.trim_matches('*').trim()))
}

#[derive(Clone, Copy)]
pub(super) struct Phase {
    pub ordinal: usize,
    pub wave: Option<u64>,
    depth: usize,
}

impl Phase {
    pub fn contains(self, text: &str) -> bool {
        heading(text).is_none_or(|(depth, _)| depth == 0 || depth > self.depth)
    }
}

pub(super) struct PhaseHeader<'a> {
    depth: usize,
    label: &'a str,
    wave: Option<u64>,
    valid: bool,
}

pub(super) fn phase_header(text: &str) -> Option<PhaseHeader<'_>> {
    static PHASE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)^(?:section\s+[B-E]\s*[:—–-]\s*)?(?:integration\s+)?",
            r"((wave|stage|phase)\s+([a-z0-9]+)(?:\s+delta)?)\b",
        ))
        .expect("valid phase header")
    });
    let (depth, body) = heading(text)?;
    let caps = PHASE.captures(body)?;
    let label = caps.get(1)?.as_str();
    let wave = if caps[2].eq_ignore_ascii_case("wave") {
        if caps[3].eq_ignore_ascii_case("map") {
            return None;
        }
        caps[3].parse::<u64>().ok().filter(|n| *n <= 9_007_199_254_740_991)
    } else {
        None
    };
    let valid = wave.is_some()
        || caps[2].eq_ignore_ascii_case("stage")
            && matches!(caps[3].to_ascii_uppercase().as_str(), "A" | "B");
    Some(PhaseHeader {
        depth,
        label,
        wave,
        valid,
    })
}

impl PlanHeaders {
    pub(super) fn declare_phase(
        &mut self,
        header: PhaseHeader<'_>,
        parent: Option<Phase>,
        span: SourceSpan,
        diagnostics: &mut Vec<ParseDiagnostic>,
    ) -> Option<Phase> {
        let phase_id = header
            .label
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
            .to_ascii_lowercase();
        if !header.valid
            || self.phase_spans.contains_key(&phase_id)
            || parent.is_some_and(|p| p.depth > 0 && header.depth > p.depth)
        {
            report_diagnostic(
                diagnostics,
                ParseDiagnosticCode::Stage,
                span,
                "phase",
                "Unknown, duplicate or nested phase.".into(),
                "Use sibling Wave N, Stage A or Stage B headings.".into(),
                None,
            );
            return None;
        }
        let ordinal = self.declared_phases.len();
        self.phase_spans.insert(phase_id.clone(), span);
        self.declared_phases.push(DeclaredPhase {
            phase_id,
            ordinal,
            label: header.label.to_owned(),
            thread_ids: Vec::new(),
        });
        Some(Phase {
            ordinal,
            wave: header.wave,
            depth: header.depth,
        })
    }

    pub(crate) fn split_path(file: &str) -> Option<(&str, &str)> {
        let (repo, path) = file.split_once(':')?;
        Some((unquote(repo), unquote(path)))
    }

    pub(super) fn record_ownership(&mut self, node: &ThreadNode) {
        let paths: Vec<_> = node
            .owned_files
            .iter()
            .filter_map(|file| {
                let (repo, path) = Self::split_path(file)?;
                Some(RepoScopedPath {
                    repo_id: repo.to_owned(),
                    path: path.to_owned(),
                })
            })
            .collect();
        if !paths.is_empty() {
            self.qualified_owned_files.insert(node.id.clone(), paths);
        }
    }
}

pub(super) fn bullet_item(text: &str) -> Option<&str> {
    let tail = text.strip_prefix(['-', '*', '+'])?;
    tail.starts_with(char::is_whitespace).then(|| tail.trim())
}

#[derive(Clone, Copy)]
enum List {
    Repositories,
    Gates,
}

#[derive(Default)]
pub(super) struct Declarations {
    active: Option<List>,
    gate_indices: HashMap<String, usize>,
    declared_gates: BTreeSet<String>,
}

impl Declarations {
    pub fn end_list(&mut self) {
        self.active = None;
    }

    pub fn consume(
        &mut self,
        row: &Line<'_>,
        headers: &mut PlanHeaders,
        diagnostics: &mut Vec<ParseDiagnostic>,
    ) -> bool {
        let text = row.text.trim();
        if text.is_empty() {
            return false;
        }
        let item = bullet_item(text);
        let label = item
            .unwrap_or(text)
            .trim_start_matches('#')
            .trim()
            .trim_matches(['*', ':']);
        match label.to_ascii_lowercase().as_str() {
            "repositories" | "repository bindings" => self.active = Some(List::Repositories),
            "external gates" | "external prerequisites" => self.active = Some(List::Gates),
            _ => match (self.active, item) {
                (Some(List::Repositories), Some(value)) => {
                    if let Some(repo) = repository(value)
                        && !headers.repository_spans.contains_key(&repo.repo_id)
                    {
                        headers
                            .repository_spans
                            .insert(repo.repo_id.clone(), row.span());
                        headers.repositories.push(repo);
                    } else {
                        report_diagnostic(
                            diagnostics,
                            ParseDiagnosticCode::Format,
                            row.span(),
                            "repositories",
                            "Invalid or duplicate repository.".into(),
                            "Use a unique repo: /workspace/path (read-only) binding.".into(),
                            None,
                        );
                    }
                }
                (Some(List::Gates), Some(value)) => {
                    self.gate(value, None, row.span(), headers, Some(diagnostics));
                }
                _ => {
                    self.end_list();
                    return false;
                }
            },
        }
        true
    }

    pub fn require(&mut self, value: &str, id: &str, span: SourceSpan, headers: &mut PlanHeaders) {
        for gate in list(value, None) {
            self.gate(&gate, Some(id), span, headers, None);
        }
    }

    fn gate(
        &mut self,
        value: &str,
        id: Option<&str>,
        span: SourceSpan,
        headers: &mut PlanHeaders,
        diagnostics: Option<&mut Vec<ParseDiagnostic>>,
    ) {
        static KIND: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?i)[\[(](human[-_ ]legal|human[-_ ]operational|release[-_ ]qualification|custom)[\])]",
            )
            .expect("valid gate kind")
        });
        let kind = KIND.captures(value).map(|caps| {
            match caps[1].to_ascii_lowercase().replace([' ', '-'], "_").as_str() {
                "human_legal" => ExternalGateKind::HumanLegal,
                "human_operational" => ExternalGateKind::HumanOperational,
                "release_qualification" => ExternalGateKind::ReleaseQualification,
                _ => ExternalGateKind::Custom,
            }
        });
        let value = KIND.replace(value, "");
        let (key, label) = value.split_once(':').unwrap_or((&value, ""));
        let key = unquote(key.trim().trim_matches('*'));
        if key.is_empty() {
            return;
        }
        if let Some(diagnostics) = diagnostics
            && !self.declared_gates.insert(key.to_owned())
        {
            report_diagnostic(
                diagnostics,
                ParseDiagnosticCode::DuplicateId,
                span,
                "externalGates",
                format!("Duplicate external gate {key}."),
                "Declare each external gate only once.".into(),
                None,
            );
            return;
        }
        let index = *self.gate_indices.entry(key.to_owned()).or_insert_with(|| {
            let index = headers.external_gates.len();
            headers.external_gates.push(ExternalGateSpec {
                gate_id: key.to_owned(),
                label: key.to_owned(),
                kind: ExternalGateKind::Custom,
                human_only: true,
                required_by_threads: Vec::new(),
            });
            index
        });
        let gate = &mut headers.external_gates[index];
        let defines_gate = id.is_none() || !self.declared_gates.contains(key);
        if defines_gate && !label.trim().is_empty() {
            gate.label = unquote(label.trim_start_matches('*')).to_owned();
        }
        if defines_gate && let Some(kind) = kind {
            gate.kind = kind;
        }
        if let Some(id) = id
            && !gate.required_by_threads.iter().any(|other| other == id)
        {
            gate.required_by_threads.push(id.to_owned());
        }
        headers
            .gate_spans
            .entry(key.to_owned())
            .or_default()
            .push(span);
    }
}

fn repository(value: &str) -> Option<RepositoryBinding> {
    static ACCESS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[\[(](?:(read[-_ ]?only|ro)|read[-_ ]?write|rw)[\])]")
            .expect("valid repository access mode")
    });
    let access = if ACCESS.captures(value).is_some_and(|c| c.get(1).is_some()) {
        RepoAccessMode::ReadOnly
    } else {
        RepoAccessMode::ReadWrite
    };
    let value = ACCESS.replace(value, "");
    let (key, root) = value.split_once([':', '='])?;
    let key = unquote(key.trim().trim_matches('*'));
    let root = unquote(root.trim_start_matches('*'));
    if key.is_empty() || root.is_empty() {
        return None;
    }
    Some(RepositoryBinding {
        repo_id: key.to_owned(),
        workspace_root: root.to_owned(),
        base_revision: None,
        access,
    })
}
