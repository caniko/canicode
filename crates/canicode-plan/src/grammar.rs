use std::collections::{BTreeMap, BTreeSet};
use std::sync::{LazyLock, OnceLock};

use regex::Regex;
use serde::{Deserialize, Serialize};

pub type PlanThreadId = String;
pub type ModelRoleId = String;
pub type ProviderInstanceId = String;
pub type EnvironmentId = String;
pub type ProjectId = String;

/// Provider instance, full model slug, effort choice ID (not the display label).
pub type Pin = [String; 3];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanLimits {
    pub max_bytes: usize,
    pub max_threads: usize,
    pub max_edges: usize,
    pub max_owned_files: usize,
    pub max_read_only_refs: usize,
    pub max_roles: usize,
    pub max_diagnostics: usize,
    pub max_task_chars: usize,
}

pub const PLAN_LIMITS: PlanLimits = PlanLimits {
    max_bytes: 524_288,
    max_threads: 128,
    max_edges: 1024,
    max_owned_files: 5,
    max_read_only_refs: 32,
    max_roles: 64,
    max_diagnostics: 256,
    max_task_chars: 120_000,
};

pub const BUILTIN_MODEL_ROLES: [&str; 6] = [
    "contract_architect",
    "worker_standard",
    "worker_complex",
    "reviewer_standard",
    "reviewer_adversarial",
    "integrator",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadKind {
    Contract,
    Micro,
    Merge,
    Gate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PlanSection {
    B,
    C,
    D,
    E,
}

impl PlanSection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::B => "B",
            Self::C => "C",
            Self::D => "D",
            Self::E => "E",
        }
    }

    pub const fn kind(self) -> ThreadKind {
        match self {
            Self::B => ThreadKind::Contract,
            Self::C => ThreadKind::Micro,
            Self::D => ThreadKind::Merge,
            Self::E => ThreadKind::Gate,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelHint {
    pub raw: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModelRoleId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetConfig {
    pub window: u64,
    pub ceiling: u64,
    pub target: u64,
    pub handoff: u64,
    pub stop: u64,
}

impl BudgetConfig {
    pub const fn is_valid(self) -> bool {
        self.target > 0
            && self.target < self.handoff
            && self.handoff < self.stop
            && self.stop < self.ceiling
            && self.ceiling <= self.window
    }
}

impl Default for BudgetConfig {
    fn default() -> Self {
        DEFAULT_BUDGET
    }
}

pub const DEFAULT_BUDGET: BudgetConfig = BudgetConfig {
    window: 272_000,
    ceiling: 258_000,
    target: 150_000,
    handoff: 180_000,
    stop: 200_000,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ProviderOptionSelectionValue {
    String(String),
    Boolean(bool),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOptionSelection {
    pub id: String,
    pub value: ProviderOptionSelectionValue,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOptionChoice {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderOptionRole {
    Reasoning,
    Mode,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ProviderOptionDescriptor {
    #[serde(rename_all = "camelCase")]
    Select {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        options: Vec<ProviderOptionChoice>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_value: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_injected_values: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<ProviderOptionRole>,
    },
    #[serde(rename_all = "camelCase")]
    Boolean {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_value: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<ProviderOptionRole>,
    },
}

impl ProviderOptionDescriptor {
    pub fn id(&self) -> &str {
        match self {
            Self::Select { id, .. } | Self::Boolean { id, .. } => id,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSelection {
    pub instance_id: ProviderInstanceId,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<ProviderOptionSelection>>,
}

impl ModelSelection {
    pub fn new(
        instance_id: ProviderInstanceId,
        model: String,
        options: Vec<ProviderOptionSelection>,
    ) -> Self {
        Self {
            instance_id,
            model,
            options: if options.is_empty() {
                None
            } else {
                Some(options)
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoleAssignmentSource {
    Workspace,
    Plan,
    Thread,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoleAssignment {
    pub role: ModelRoleId,
    pub source: RoleAssignmentSource,
    pub selection: ModelSelection,
    pub effort: String,
    pub fresh_context: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRolePin {
    pub role: ModelRoleId,
    pub pin: Pin,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndOfCycleReview {
    pub text: String,
    pub model_matches: bool,
    pub max_fix_cycles: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadNode {
    pub id: PlanThreadId,
    pub display_label: String,
    pub title: String,
    pub kind: ThreadKind,
    pub section: PlanSection,
    pub depends_on: Vec<PlanThreadId>,
    pub owned_files: Vec<String>,
    pub read_only_refs: Vec<String>,
    pub est_peak_context: u64,
    pub run_why: String,
    pub review_why: String,
    pub prompt: String,
    pub declared_wave: Option<u64>,
    pub run_role: ModelRoleId,
    pub review_role: ModelRoleId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_hint: Option<ModelHint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_hint: Option<ModelHint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_model: Option<Pin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_model: Option<Pin>,
    pub review_fresh: bool,
    #[serde(default)]
    pub files_to_edit_create: Vec<String>,
    #[serde(default)]
    pub verification_commands: Vec<String>,
    #[serde(default = "default_end_of_cycle_review")]
    pub end_of_cycle_review: EndOfCycleReview,
}

fn default_end_of_cycle_review() -> EndOfCycleReview {
    EndOfCycleReview {
        text: String::new(),
        model_matches: false,
        max_fix_cycles: None,
    }
}

/// Half-open UTF-16 offsets into the original source, with a one-based start line.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSpan {
    pub start: usize,
    pub end: usize,
    pub line: usize,
}

impl SourceSpan {
    pub const EMPTY: Self = Self {
        start: 0,
        end: 0,
        line: 1,
    };

    pub const fn with_end(self, end: usize) -> Self {
        Self {
            start: self.start,
            end,
            line: self.line,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSourceMap {
    pub section: SourceSpan,
    pub header: SourceSpan,
    pub metadata: SourceSpan,
    pub prompt: SourceSpan,
    pub fields: BTreeMap<String, SourceSpan>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSourceMap {
    #[serde(default = "default_empty_span")]
    pub header: SourceSpan,
    pub section_a: SourceSpan,
    pub threads: Vec<ThreadSourceMap>,
}

const fn default_empty_span() -> SourceSpan {
    SourceSpan::EMPTY
}

impl Default for PlanSourceMap {
    fn default() -> Self {
        Self {
            header: SourceSpan::EMPTY,
            section_a: SourceSpan::EMPTY,
            threads: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryRow {
    pub id: PlanThreadId,
    pub wave_depends_on: String,
    pub owned_files_count: u64,
    pub est_peak_context: u64,
    pub run_model: String,
    pub review_model: String,
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParseDiagnosticCode {
    Format,
    Incomplete,
    Limit,
    DuplicateId,
    Dependency,
    Cycle,
    Stage,
    Ownership,
    Glob,
    Conflict,
    Budget,
    Summary,
    Role,
    Effort,
    Fresh,
    Policy,
    Stale,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticSeverity {
    Error,
    Warning,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseDiagnostic {
    pub code: ParseDiagnosticCode,
    pub severity: DiagnosticSeverity,
    pub line: usize,
    pub column: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<PlanThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_ids: Option<Vec<PlanThreadId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    pub message: String,
    pub fix: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanDocument {
    pub title: String,
    pub budget: BudgetConfig,
    pub roles: Vec<ModelRolePin>,
    pub summary: Vec<SummaryRow>,
    pub threads: Vec<ThreadNode>,
    pub source_map: PlanSourceMap,
    #[serde(skip)]
    pub summary_omitted: bool,
}

impl<'de> Deserialize<'de> for PlanDocument {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PlanDocumentRaw {
            title: String,
            budget: BudgetConfig,
            roles: Vec<ModelRolePin>,
            #[serde(default)]
            summary: Option<Vec<SummaryRow>>,
            threads: Vec<ThreadNode>,
            source_map: PlanSourceMap,
        }
        let raw = PlanDocumentRaw::deserialize(deserializer)?;
        let summary_omitted = raw.summary.is_none();
        Ok(Self {
            title: raw.title,
            budget: raw.budget,
            roles: raw.roles,
            summary: raw.summary.unwrap_or_default(),
            threads: raw.threads,
            source_map: raw.source_map,
            summary_omitted,
        })
    }
}

impl Default for PlanDocument {
    fn default() -> Self {
        Self {
            title: String::new(),
            budget: DEFAULT_BUDGET,
            roles: Vec::new(),
            summary: Vec::new(),
            threads: Vec::new(),
            source_map: PlanSourceMap::default(),
            summary_omitted: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyEdge {
    pub from: PlanThreadId,
    pub to: PlanThreadId,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphAnalysis {
    pub edges: Vec<DependencyEdge>,
    pub waves: Vec<Vec<PlanThreadId>>,
    pub critical_path: Vec<PlanThreadId>,
    pub max_parallelism: usize,
    pub initial_frontier: Vec<PlanThreadId>,
    pub blocked: Vec<PlanThreadId>,
    pub cycles: Vec<Vec<PlanThreadId>>,
    pub cycle_members: Vec<PlanThreadId>,
    pub ancestors: BTreeMap<PlanThreadId, BTreeSet<PlanThreadId>>,
    pub descendants: BTreeMap<PlanThreadId, BTreeSet<PlanThreadId>>,
    pub fan_in: BTreeMap<PlanThreadId, usize>,
    pub fan_out: BTreeMap<PlanThreadId, usize>,
    pub max_micro_parallelism: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub instance_id: ProviderInstanceId,
    pub model: String,
    pub option_descriptors: Vec<ProviderOptionDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_options: Option<Vec<ProviderOptionSelection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub efforts: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_efforts: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnavailableRole {
    pub role: ModelRoleId,
    pub effort: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingContext {
    pub catalog: Vec<CatalogModel>,
    pub defaults: Vec<ModelRolePin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_roles: Option<Vec<UnavailableRole>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_default: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_required: Option<bool>,
    pub roles_revision: i64,
    pub policy_snapshot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPolicy {
    pub fresh_context: bool,
    pub inputs: [String; 3],
    pub max_passes: u32,
    pub max_fix_cycles: u32,
}

impl ReviewPolicy {
    pub fn canonical() -> Self {
        Self {
            fresh_context: true,
            inputs: [
                "acceptance".to_string(),
                "ownedDiff".to_string(),
                "testOutput".to_string(),
            ],
            max_passes: 1,
            max_fix_cycles: 2,
        }
    }
}

impl Default for ReviewPolicy {
    fn default() -> Self {
        Self::canonical()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRoute {
    pub run: ModelRoleAssignment,
    pub review: ModelRoleAssignment,
    pub run_why: String,
    pub review_why: String,
}

pub type Routes = BTreeMap<PlanThreadId, ThreadRoute>;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanGraph {
    pub document: PlanDocument,
    pub analysis: GraphAnalysis,
    pub diagnostics: Vec<ParseDiagnostic>,
    pub routes: Routes,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledThread {
    pub id: PlanThreadId,
    pub display_label: String,
    pub title: String,
    pub kind: ThreadKind,
    pub section: PlanSection,
    pub depends_on: Vec<PlanThreadId>,
    pub owned_files: Vec<String>,
    pub read_only_refs: Vec<String>,
    pub est_peak_context: u64,
    pub run_why: String,
    pub review_why: String,
    pub prompt: String,
    pub run: ModelRoleAssignment,
    pub review: ModelRoleAssignment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledExecutionPlan {
    pub version: u32,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub title: String,
    pub budget: BudgetConfig,
    pub review_policy: ReviewPolicy,
    pub handoff_max_words: u32,
    pub threads: Vec<CompiledThread>,
    pub edges: Vec<DependencyEdge>,
    pub waves: Vec<Vec<PlanThreadId>>,
    pub critical_path: Vec<PlanThreadId>,
    pub max_parallelism: usize,
    pub initial_frontier: Vec<PlanThreadId>,
    pub roles_revision: u64,
    pub policy_snapshot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Line<'a> {
    pub start: usize,
    pub end: usize,
    pub byte_start: usize,
    pub byte_end: usize,
    pub line: usize,
    pub text: &'a str,
}

impl Line<'_> {
    pub const fn span(&self) -> SourceSpan {
        SourceSpan {
            start: self.start,
            end: self.end,
            line: self.line,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fence {
    pub start: usize,
    pub end: usize,
    pub byte_start: usize,
    pub byte_end: usize,
    pub line: usize,
    pub info: String,
    pub body: SourceSpan,
    pub body_byte_start: usize,
    pub body_byte_end: usize,
    pub closed: bool,
}

impl Fence {
    pub const fn span(&self) -> SourceSpan {
        SourceSpan {
            start: self.start,
            end: self.end,
            line: self.line,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Block<'a> {
    Line(Line<'a>),
    Fence(Fence),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ModelSpec {
    pub hint: Option<ModelHint>,
    pub pin: Option<Pin>,
    pub why: String,
}

pub fn utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.chars().map(char::len_utf16).sum()
    }
}

/// Converts a UTF-16 code unit offset into a UTF-8 byte offset on a valid char boundary.
pub fn utf16_to_byte_offset(source: &str, target_utf16: usize) -> Option<usize> {
    if target_utf16 == 0 {
        return Some(0);
    }
    if source.is_ascii() {
        return (target_utf16 <= source.len()).then_some(target_utf16);
    }
    let mut u16_pos = 0usize;
    for (byte_idx, ch) in source.char_indices() {
        if u16_pos == target_utf16 {
            return Some(byte_idx);
        }
        if u16_pos > target_utf16 {
            return None;
        }
        u16_pos += ch.len_utf16();
    }
    (u16_pos == target_utf16).then_some(source.len())
}

pub fn utf16_slice(source: &str, start_utf16: usize, end_utf16: usize) -> Option<&str> {
    if start_utf16 > end_utf16 {
        return None;
    }
    let start_byte = utf16_to_byte_offset(source, start_utf16)?;
    let end_byte = utf16_to_byte_offset(source, end_utf16)?;
    source.get(start_byte..end_byte)
}

pub fn lines_in_range<'a>(
    source: &'a str,
    mut byte_pos: usize,
    mut utf16_pos: usize,
    mut line: usize,
    end_byte: usize,
) -> Vec<Line<'a>> {
    let mut out = Vec::new();
    let bytes = source.as_bytes();
    while byte_pos < end_byte {
        let line_byte_start = byte_pos;
        let line_utf16_start = utf16_pos;
        let mut stop = byte_pos;
        while stop < end_byte && bytes[stop] != b'\n' && bytes[stop] != b'\r' {
            stop += 1;
        }
        let text = &source[line_byte_start..stop];
        let text_u16 = utf16_len(text);
        let line_utf16_end = line_utf16_start + text_u16;
        out.push(Line {
            start: line_utf16_start,
            end: line_utf16_end,
            byte_start: line_byte_start,
            byte_end: stop,
            line,
            text,
        });
        if stop == end_byte {
            break;
        }
        if bytes[stop] == b'\r' && stop + 1 < end_byte && bytes[stop + 1] == b'\n' {
            byte_pos = stop + 2;
            utf16_pos = line_utf16_end + 2;
        } else {
            byte_pos = stop + 1;
            utf16_pos = line_utf16_end + 1;
        }
        line += 1;
    }
    out
}

pub fn fence_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^ {0,3}(`{3,}|~{3,})(.*)$").expect("valid regex"))
}

pub fn section_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i-u)^ {0,3}#{2,4}[ \t]+Section[ \t]+([A-E])\b").expect("valid regex"))
}

pub fn thread_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^\*\*(Thread\s+\d+|Subsystem\s+Integration\s+\d+|Final\s+Thread)\s*:(.*)\*\*$")
            .expect("valid regex")
    })
}

/// Yields lines and opaque fenced code blocks identically to TS `blocks(source)`.
pub fn blocks(source: &str) -> Vec<Block<'_>> {
    struct OpenFence {
        marker: String,
        info: String,
        start: usize,
        byte_start: usize,
        at_end: usize,
        line: usize,
        body_start: usize,
        body_byte_start: usize,
    }

    let (start_byte, start_utf16) = if source.starts_with('\u{FEFF}') {
        ('\u{FEFF}'.len_utf8(), 1)
    } else {
        (0, 0)
    };
    let source_utf16_len = utf16_len(source);
    let source_byte_len = source.len();
    let rows = lines_in_range(source, start_byte, start_utf16, 1, source_byte_len);

    let fence_re = fence_regex();
    let mut open: Option<OpenFence> = None;
    let mut last_end = 0usize;
    let mut last_byte_end = 0usize;
    let mut result = Vec::with_capacity(rows.len());

    for row in rows {
        let caps = fence_re.captures(row.text);
        if let Some(ref opened) = open {
            if let Some(ref c) = caps
                && let Some(marker) = c.get(1)
                && marker.as_str().starts_with(&opened.marker)
                && c.get(2).is_none_or(|rest| rest.as_str().trim().is_empty())
            {
                let opened = open.take().expect("open fence");
                result.push(Block::Fence(Fence {
                    start: opened.start,
                    end: row.end,
                    byte_start: opened.byte_start,
                    byte_end: row.byte_end,
                    line: opened.line,
                    info: opened.info,
                    body: SourceSpan {
                        start: opened.body_start,
                        end: last_end,
                        line: opened.line + 1,
                    },
                    body_byte_start: opened.body_byte_start,
                    body_byte_end: last_byte_end,
                    closed: true,
                }));
            } else {
                last_end = row.end;
                last_byte_end = row.byte_end;
            }
        } else if let Some(c) = caps
            && let Some(marker) = c.get(1)
        {
            let eol_len = if source[row.byte_end..].starts_with("\r\n") {
                2
            } else {
                1
            };
            last_end = (row.end + eol_len).min(source_utf16_len);
            last_byte_end = (row.byte_end + eol_len).min(source_byte_len);
            open = Some(OpenFence {
                marker: marker.as_str().to_string(),
                info: c.get(2).map_or("", |m| m.as_str().trim()).to_string(),
                start: row.start,
                byte_start: row.byte_start,
                at_end: row.end,
                line: row.line,
                body_start: last_end,
                body_byte_start: last_byte_end,
            });
        } else {
            result.push(Block::Line(row));
        }
    }

    if let Some(opened) = open {
        let body_line = if opened.at_end == source_utf16_len {
            opened.line
        } else {
            opened.line + 1
        };
        result.push(Block::Fence(Fence {
            start: opened.start,
            end: source_utf16_len,
            byte_start: opened.byte_start,
            byte_end: source_byte_len,
            line: opened.line,
            info: opened.info,
            body: SourceSpan {
                start: opened.body_start,
                end: source_utf16_len,
                line: body_line,
            },
            body_byte_start: opened.body_byte_start,
            body_byte_end: source_byte_len,
            closed: false,
        }));
    }

    result
}

pub fn has_plan_document_marker(source: &str) -> bool {
    let re = section_regex();
    blocks(source)
        .into_iter()
        .any(|block| matches!(block, Block::Line(line) if re.is_match(line.text)))
}

pub fn unquote(text: &str) -> &str {
    let trimmed = text.trim();
    if trimmed.contains(['\n', '\r']) {
        return trimmed;
    }
    let inner = if let Some(rest) = trimmed
        .strip_prefix('`')
        .and_then(|s| s.strip_suffix('`'))
    {
        rest
    } else if let Some(rest) = trimmed
        .strip_prefix("**")
        .and_then(|s| s.strip_suffix("**"))
    {
        rest
    } else {
        trimmed
    };
    inner.trim()
}

pub use canicode_protocol::primitives::is_valid_plan_thread_id;

pub fn is_valid_model_role_id(s: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9_]{0,63}$").expect("valid regex"));
    re.is_match(s) && !matches!(s, "proto" | "constructor" | "prototype")
}

pub fn is_trimmed_non_empty(s: &str) -> bool {
    !s.is_empty() && s.trim() == s
}

pub fn is_valid_provider_instance_id(s: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[a-zA-Z][a-zA-Z0-9_-]*$").expect("valid regex"));
    is_trimmed_non_empty(s) && s.chars().count() <= 64 && re.is_match(s)
}

pub fn is_valid_pin(pin: &Pin) -> bool {
    is_valid_provider_instance_id(&pin[0])
        && is_trimmed_non_empty(&pin[1])
        && is_trimmed_non_empty(&pin[2])
}

pub fn thread_id(label: &str) -> Option<PlanThreadId> {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:threads?|(subsystem\s+integration))\s+").expect("valid regex")
    });
    let label = unquote(label);
    if label.eq_ignore_ascii_case("Final Thread") {
        return Some("FINAL".into());
    }
    let caps = PREFIX.captures(label);
    let token = caps.as_ref().map_or(label, |c| &label[c[0].len()..]);
    let id = unquote(token);
    if !is_valid_plan_thread_id(id) {
        return None;
    }
    // Keep v1 numeric headings, but never prefix or case-fold a flexible ID.
    if !token.starts_with('`') && id.bytes().all(|b| b.is_ascii_digit()) {
        if caps.is_some_and(|c| c.get(1).is_some()) && id.len() <= 5 {
            return Some(format!("SI{id}"));
        }
        if id.len() <= 9 {
            return Some(format!("T{id}"));
        }
    }
    Some(id.to_owned())
}

pub(crate) fn is_contract_id(id: &str) -> bool {
    id.eq_ignore_ascii_case("T0")
        || id.eq_ignore_ascii_case("0-Delta")
        || id.eq_ignore_ascii_case("T0-Delta")
}

pub(crate) fn is_gate_id(id: &str) -> bool {
    id.eq_ignore_ascii_case("FINAL") || id.eq_ignore_ascii_case("Final-Gate")
}

pub(crate) fn is_integration_id(id: &str) -> bool {
    matches!(
        id.as_bytes(),
        [b'S' | b's', b'0'..=b'9', ..] | [b'S' | b's', b'I' | b'i', b'0'..=b'9', ..]
    )
}

pub fn dependency_field(fields: Option<&BTreeMap<String, SourceSpan>>) -> &'static str {
    let Some(fields) = fields else {
        return "dependsOn";
    };
    if fields.contains_key("waveDependsOn") {
        "waveDependsOn"
    } else if fields.contains_key("wave") && !fields.contains_key("dependsOn") {
        "wave"
    } else {
        "dependsOn"
    }
}

pub fn wave_and_dependencies(value: &str) -> (Option<u64>, String) {
    static RE: OnceLock<Regex> = OnceLock::new();
    static SEQ_RE: OnceLock<Regex> = OnceLock::new();

    // Keep quoting on dependencies: `None` can name a thread, unlike bare None.
    let trimmed = value.trim();
    let trimmed = if trimmed.matches('`').count() == 2 { unquote(trimmed) } else { trimmed };
    let replaced = trimmed.replacen("*(", "(", 1);
    let cleaned = replaced
        .strip_suffix(")*")
        .map_or(replaced.as_str(), |prefix| {
            // Will append ')' below
            prefix
        });
    let cleaned_owned;
    let cleaned = if replaced.ends_with(")*") {
        cleaned_owned = format!("{cleaned})");
        cleaned_owned.as_str()
    } else {
        cleaned
    };

    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)^`?(?:wave\s*`?)?(\d+)`?\s*(?:[/;,:-]\s*|\(\s*)?(?:depends\s+on\s*:?\s*)?(.*)$")
            .expect("valid regex")
    });
    let Some(caps) = re.captures(cleaned) else {
        return (None, String::new());
    };
    let wave = caps
        .get(1)
        .and_then(|m| m.as_str().parse::<u64>().ok())
        .filter(|&n| n <= 9_007_199_254_740_991);
    let raw_deps = caps.get(2).map_or("", |m| m.as_str());
    let deps_stripped = raw_deps.strip_suffix(')').unwrap_or(raw_deps).trim();
    let seq_re = SEQ_RE
        .get_or_init(|| Regex::new(r"(?i)^sequential prerequisite$").expect("valid regex"));
    let dependencies = if seq_re.is_match(deps_stripped) {
        "None".to_string()
    } else {
        deps_stripped.to_string()
    };
    (wave, dependencies)
}

pub fn list(value: &str, limit: Option<usize>) -> Vec<String> {
    list_items(value, limit, false)
}

pub(crate) fn dependency_list(value: &str, limit: usize) -> Vec<String> {
    list_items(value, Some(limit), true)
}

fn list_items(value: &str, limit: Option<usize>, dependencies: bool) -> Vec<String> {
    static EMPTY_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = value.trim();
    let inner = if !trimmed.contains(['\n', '\r'])
        && let Some(rest) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
    {
        rest.trim()
    } else {
        trimmed
    };
    if inner.is_empty() {
        return Vec::new();
    }
    let empty_re =
        EMPTY_RE.get_or_init(|| Regex::new(r"(?i)^(?:none|n/a|—|-|\[\])$").expect("valid regex"));
    let quoted_id = dependencies && inner.starts_with('`') && inner.ends_with('`');
    if !quoted_id && empty_re.is_match(unquote(inner)) {
        return Vec::new();
    }
    let iter = inner.split([',', ';']).map(|part| unquote(part).to_string());
    match limit {
        Some(n) => iter.take(n).collect(),
        None => iter.collect(),
    }
}

pub fn context_tokens(value: &str) -> Option<u64> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^[~≈<≤]?\s*([0-9][0-9,_]*(?:\.[0-9]+)?)(?:\s*((?i-u:[km])))?(?:\s*(?i-u:tokens?))?$")
            .expect("valid regex")
    });
    let caps = re.captures(unquote(value))?;
    let num_str = caps.get(1)?.as_str().replace([',', '_'], "");
    let base: f64 = num_str.parse().ok()?;
    let mult = match caps.get(2).map(|m| m.as_str().to_ascii_lowercase()).as_deref() {
        Some("k") => 1_000.0,
        Some("m") => 1_000_000.0,
        _ => 1.0,
    };
    let tokens = base * mult;
    if tokens.is_finite()
        && tokens >= 0.0
        && tokens.fract() == 0.0
        && tokens <= 9_007_199_254_740_991.0
    {
        Some(tokens as u64)
    } else {
        None
    }
}

pub fn model_spec(value: &str) -> ModelSpec {
    static TAGGED_RE: OnceLock<Regex> = OnceLock::new();
    static EFFORT_RE: OnceLock<Regex> = OnceLock::new();

    let (before_dash, why) = match value.find('—') {
        None => (value, String::new()),
        Some(idx) => {
            let after = value[idx + '—'.len_utf8()..].trim();
            let stripped = if !after.contains(['\n', '\r'])
                && let Some(inner) = after.strip_prefix('*').and_then(|s| s.strip_suffix('*'))
            {
                inner.trim()
            } else {
                after
            };
            (&value[..idx], stripped.to_string())
        }
    };

    let raw = unquote(before_dash);
    if raw.is_empty() {
        return ModelSpec {
            hint: None,
            pin: None,
            why,
        };
    }

    let tagged_re =
        TAGGED_RE.get_or_init(|| Regex::new(r"(?i)^(?:role\s*:\s*|@)(\S*)(.*)$").expect("valid regex"));
    let mut role: Option<ModelRoleId> = None;
    let mut spec = raw;
    if let Some(caps) = tagged_re.captures(raw) {
        let candidate = caps.get(1).map_or("", |m| m.as_str());
        if !is_valid_model_role_id(candidate) {
            return ModelSpec {
                hint: None,
                pin: None,
                why,
            };
        }
        role = Some(candidate.to_string());
        spec = caps.get(2).map_or("", |m| m.as_str()).trim();
        if spec.is_empty() {
            return ModelSpec {
                hint: Some(ModelHint {
                    raw: raw.to_string(),
                    model: None,
                    effort: None,
                    role,
                }),
                pin: None,
                why,
            };
        }
        if !spec.starts_with('[') {
            return ModelSpec {
                hint: None,
                pin: None,
                why,
            };
        }
    }

    if spec.starts_with('[') {
        if !spec.ends_with(']') {
            return ModelSpec {
                hint: None,
                pin: None,
                why,
            };
        }
        let tuple: Vec<String> = list(spec, Some(4))
            .into_iter()
            .map(|part| {
                if !part.contains(['\n', '\r'])
                    && let Some(inner) = part.strip_prefix('"').and_then(|s| s.strip_suffix('"'))
                {
                    inner.to_string()
                } else {
                    part
                }
            })
            .collect();
        if tuple.len() == 3 {
            let pin: Pin = [tuple[0].clone(), tuple[1].clone(), tuple[2].clone()];
            if is_valid_pin(&pin) {
                return ModelSpec {
                    hint: Some(ModelHint {
                        raw: raw.to_string(),
                        model: Some(pin[1].clone()),
                        effort: Some(pin[2].clone()),
                        role,
                    }),
                    pin: Some(pin),
                    why,
                };
            }
        }
        return ModelSpec {
            hint: None,
            pin: None,
            why,
        };
    }

    let text = raw.replace('`', "");
    let effort_re = EFFORT_RE.get_or_init(|| {
        Regex::new(
            r"(?i)[\s/:(](?:effort\s*[:=]\s*)?(off|none|auto|minimal|low|medium|high|xhigh|max)(?:\s+effort)?\)?$",
        )
        .expect("valid regex")
    });
    let (effort, name_prefix) = match effort_re.captures(&text) {
        Some(caps) => {
            let m = caps.get(0).expect("full match");
            let eff = caps.get(1).map(|g| g.as_str().to_ascii_lowercase());
            (eff, &text[..m.start()])
        }
        None => (None, text.as_str()),
    };
    let name_trimmed = name_prefix.trim();
    let name = name_trimmed
        .strip_suffix(['/', ':', '('])
        .unwrap_or(name_trimmed)
        .trim();

    match name.find(':') {
        None => {
            if name.is_empty() {
                return ModelSpec {
                    hint: None,
                    pin: None,
                    why,
                };
            }
            ModelSpec {
                hint: Some(ModelHint {
                    raw: raw.to_string(),
                    model: Some(name.to_string()),
                    effort,
                    role: None,
                }),
                pin: None,
                why,
            }
        }
        Some(colon) => {
            let instance = name[..colon].trim();
            let model = name[colon + 1..].trim();
            if model.is_empty() {
                return ModelSpec {
                    hint: None,
                    pin: None,
                    why,
                };
            }
            let Some(eff) = effort else {
                return ModelSpec {
                    hint: None,
                    pin: None,
                    why,
                };
            };
            let pin: Pin = [instance.to_string(), model.to_string(), eff.clone()];
            if is_valid_pin(&pin) {
                ModelSpec {
                    hint: Some(ModelHint {
                        raw: raw.to_string(),
                        model: Some(model.to_string()),
                        effort: Some(eff),
                        role: None,
                    }),
                    pin: Some(pin),
                    why,
                }
            } else {
                ModelSpec {
                    hint: None,
                    pin: None,
                    why,
                }
            }
        }
    }
}
