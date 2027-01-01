//! Draft-thread `"Preview multi-thread plan"` composer action with all P0 review fixes:
//! 1. Resolves >=32 KiB pasted-text attachments + `.md`/`.txt` attachments via a strict
//!    512 KiB (524,288-byte) UTF-8 validator while stripping inline context chip padding.
//! 2. Disables during `composer_send_held`, `is_send_busy`, active voice transcription,
//!    non-draft routes, missing project, or empty plan content, and guards async reads
//!    against concurrent draft/target mutation.
//! 3. Preserves tooltip discoverability even while disabled via a focusable wrapper
//!    (`role="group"`, `tabindex=0` when disabled, localized label).
//! 4. Stages token import in [`PlanImportStore`] with zero raw plan text in URLs or route params.

use std::collections::BTreeMap;

use canicode_plan::PLAN_LIMITS;
use canicode_protocol::primitives::{EnvironmentId, ProjectId};
use serde::{Deserialize, Serialize};

use crate::canicode_ext::execution_plan::{
    PlanImportStore, StagedPlanImport, is_opaque_import_token,
};
use crate::canicode_ext::i18n::{Locale, MessageKey, translate};

/// Minimum pasted text size (32 KiB) where the composer converts pastes into pasted-text attachments.
pub const LARGE_PASTE_ATTACHMENT_THRESHOLD_BYTES: usize = 32 * 1024;

/// Maximum UTF-8 byte length (512 KiB = 524,288 bytes) accepted for a plan source.
pub const MAX_PLAN_SOURCE_UTF8_BYTES: usize = PLAN_LIMITS.max_bytes;

const COMPOSER_CONTEXT_HREF_PREFIX: &str = "t3-context://v1/";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComposerRouteKind {
    Draft,
    ExistingThread,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ComposerAttachmentSource {
    PastedText,
    SelectedFile,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerFileAttachment {
    pub id: String,
    pub name: String,
    pub source: ComposerAttachmentSource,
    /// Raw file bytes (or `None` if unreadable/unloaded).
    pub bytes: Option<Vec<u8>>,
}

impl ComposerFileAttachment {
    pub fn pasted_text(id: impl Into<String>, name: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            source: ComposerAttachmentSource::PastedText,
            bytes: Some(text.into().into_bytes()),
        }
    }

    pub fn selected_file(id: impl Into<String>, name: impl Into<String>, bytes: Vec<u8>) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            source: ComposerAttachmentSource::SelectedFile,
            bytes: Some(bytes),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanSourceError {
    Empty,
    TooLarge,
    InvalidUtf8,
}

impl PlanSourceError {
    pub fn localized_message(self, locale: Locale) -> &'static str {
        match self {
            Self::TooLarge => translate(locale, MessageKey::PlanExceedsLimit),
            Self::InvalidUtf8 => translate(locale, MessageKey::PlanInvalidUtf8),
            Self::Empty => translate(locale, MessageKey::PlanEmpty),
        }
    }
}

/// Returns true for pasted-text attachments and `.md`/`.txt` files (ASCII case-insensitive).
pub fn is_composer_plan_file(attachment: &ComposerFileAttachment) -> bool {
    if attachment.source == ComposerAttachmentSource::PastedText {
        return true;
    }
    let lower = attachment.name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".txt")
}

/// FNV-1a 64-bit hash matching `packages/shared/src/composerContextReferences.ts`.
fn fnv1a64_utf16(value: &str) -> String {
    let units: Vec<u16> = value.encode_utf16().collect();
    let mut forward: u32 = 0x811c_9dc5;
    let mut reverse: u32 = 0x9dc5_811c;
    let len = units.len();
    for i in 0..len {
        forward ^= u32::from(units[i]);
        forward = forward.wrapping_mul(0x0100_0193);
        reverse ^= u32::from(units[len - 1 - i]);
        reverse = reverse.wrapping_mul(0x0100_0193);
    }
    format!("{forward:08x}{reverse:08x}")
}

fn is_valid_context_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Computes the exact kind-scoped composer context ID matching `toKindScopedComposerContextId`.
pub fn to_kind_scoped_composer_context_id(kind: &str, producer_id: &str) -> String {
    let raw = format!("{kind}_{producer_id}");
    if is_valid_context_id(&raw) {
        return raw;
    }
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    let truncated: String = trimmed.chars().take(48).collect();
    let prefix = if truncated.is_empty() {
        "ctx"
    } else {
        truncated.as_str()
    };
    format!("{prefix}-{}", fnv1a64_utf16(&raw))
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ContextReferenceSpan {
    start: usize,
    end: usize,
    context_id: String,
}

/// Finds inline `[label](t3-context://v1/<kind>/<contextId>)` and `![...](...)` chips in O(N) time.
fn collect_composer_context_references(text: &str) -> Vec<ContextReferenceSpan> {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut search_from = 0;
    let needle = "](t3-context://v1/";

    while let Some(rel) = text[search_from..].find(needle) {
        let close_bracket = search_from + rel;
        let href_start = close_bracket + 2;
        let max_href_end = (href_start + 201).min(bytes.len());
        let Some(close_paren_rel) = bytes[href_start..max_href_end]
            .iter()
            .position(|&b| b == b')')
        else {
            search_from = href_start;
            continue;
        };
        let href_end = href_start + close_paren_rel;
        let href = &text[href_start..href_end];
        let parsed_id = if href.len() <= 200 && !href.chars().any(char::is_whitespace) {
            href.strip_prefix(COMPOSER_CONTEXT_HREF_PREFIX)
                .and_then(|rest| rest.split_once('/'))
                .and_then(|(kind, context_id)| {
                    (!kind.is_empty()
                        && kind.len() <= 40
                        && kind
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                        && is_valid_context_id(context_id))
                    .then_some(context_id)
                })
        } else {
            None
        };
        let Some(context_id) = parsed_id else {
            search_from = href_start;
            continue;
        };

        let min_start = spans.last().map_or(0, |s: &ContextReferenceSpan| s.end);
        let prefix = &text[min_start..close_bracket];
        let mut open_bracket = None;
        let mut char_count = 0usize;
        for (rel_idx, ch) in prefix.char_indices().rev() {
            if ch == '[' {
                open_bracket = Some(min_start + rel_idx);
                break;
            }
            if ch == ']' || ch == '\n' {
                break;
            }
            char_count += 1;
            if char_count > 512 {
                break;
            }
        }
        let Some(open_idx) = open_bracket else {
            search_from = href_start;
            continue;
        };
        let start = if open_idx > min_start && bytes[open_idx - 1] == b'!' {
            open_idx - 1
        } else {
            open_idx
        };
        let end = href_end + 1;
        spans.push(ContextReferenceSpan {
            start,
            end,
            context_id: context_id.to_string(),
        });
        search_from = end;
    }
    spans
}

/// Removes inline `t3-context://v1/...` chips so chip padding alone never counts as plan content.
pub fn strip_inline_context_references(text: &str) -> String {
    let refs = collect_composer_context_references(text);
    if refs.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for r in refs {
        out.push_str(&text[cursor..r.start]);
        cursor = r.end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// Resolves plan Markdown from composer prompt text + pasted-text/`.md`/`.txt` attachments
/// while enforcing the strict UTF-8 byte ceiling (`max_utf8_bytes`, default 524,288 bytes).
pub fn resolve_composer_plan_source(
    text: &str,
    attachments: &[ComposerFileAttachment],
    max_utf8_bytes: usize,
) -> Result<String, PlanSourceError> {
    let mut files: BTreeMap<String, &ComposerFileAttachment> = BTreeMap::new();
    let mut file_order: Vec<String> = Vec::new();
    for attachment in attachments.iter().filter(|a| is_composer_plan_file(a)) {
        let key = to_kind_scoped_composer_context_id("file", &attachment.id);
        if !files.contains_key(&key) {
            file_order.push(key.clone());
        }
        files.insert(key, attachment);
    }

    enum Part<'a> {
        Text(&'a str),
        File(&'a ComposerFileAttachment),
    }

    let mut parts: Vec<Part<'_>> = Vec::new();
    let mut cursor = 0;
    for r in collect_composer_context_references(text) {
        let before = &text[cursor..r.start];
        if !before.trim().is_empty() {
            parts.push(Part::Text(before));
        }
        if let Some(attachment) = files.remove(&r.context_id) {
            parts.push(Part::File(attachment));
        }
        cursor = r.end;
    }
    let tail = &text[cursor..];
    if !tail.trim().is_empty() {
        parts.push(Part::Text(tail));
    }
    for key in file_order {
        if let Some(attachment) = files.remove(&key) {
            parts.push(Part::File(attachment));
        }
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut remaining = max_utf8_bytes as isize;
    for part in parts {
        if !chunks.is_empty() {
            remaining -= 1;
        }
        match part {
            Part::Text(s) => {
                remaining -= s.len() as isize;
                if remaining < 0 {
                    return Err(PlanSourceError::TooLarge);
                }
                chunks.push(s.to_string());
            }
            Part::File(attachment) => {
                let Some(bytes) = &attachment.bytes else {
                    return Err(PlanSourceError::InvalidUtf8);
                };
                remaining -= bytes.len() as isize;
                if remaining < 0 {
                    return Err(PlanSourceError::TooLarge);
                }
                let decoded =
                    std::str::from_utf8(bytes).map_err(|_| PlanSourceError::InvalidUtf8)?;
                chunks.push(decoded.to_string());
            }
        }
    }

    let source = chunks.join("\n");
    if source.trim().is_empty() {
        Err(PlanSourceError::Empty)
    } else {
        Ok(source)
    }
}

/// Placement of the plan preview button in the composer action bar.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComposerActionPosition {
    BeforeSubmit,
}

/// Snapshot of draft composer inputs driving the `"Preview multi-thread plan"` button.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComposerPlanActionInput {
    pub route_kind: ComposerRouteKind,
    pub environment_id: EnvironmentId,
    pub active_project_id: Option<ProjectId>,
    pub target_key: String,
    pub prompt: String,
    pub attachments: Vec<ComposerFileAttachment>,
    pub composer_send_held: bool,
    pub is_send_busy: bool,
    pub voice_transcription_active: bool,
    pub hidden_thread: bool,
    pub locale: Locale,
}

/// View model rendered by the composer action bar slot next to Submit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerPlanActionView {
    pub visible: bool,
    pub disabled: bool,
    pub position: ComposerActionPosition,
    pub icon: String,
    pub label: String,
    /// Always populated so the tooltip remains discoverable even when `disabled == true`.
    pub tooltip_text: String,
    pub tooltip_wrapper_role: String,
    /// `Some(0)` when disabled so keyboard focus reaches the tooltip trigger; `None` when enabled.
    pub tooltip_wrapper_tab_index: Option<i32>,
}

/// Navigation target emitted when a plan source is staged for `/execution-plans`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPreviewNavigation {
    pub route_path: String,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub import_token: String,
}

impl PlanPreviewNavigation {
    /// Builds `/execution-plans?env=<env>&project=<project>&importToken=<token>` with zero raw plan text.
    pub fn build(
        environment_id: EnvironmentId,
        project_id: ProjectId,
        import_token: String,
    ) -> Result<Self, &'static str> {
        if !is_opaque_import_token(&import_token) {
            return Err("import_token must be an opaque ASCII token");
        }
        let route_path = format!(
            "/execution-plans?env={}&project={}&importToken={}",
            percent_encode_query(&environment_id.as_str()),
            percent_encode_query(&project_id.as_str()),
            import_token,
        );
        Ok(Self {
            route_path,
            environment_id,
            project_id,
            import_token,
        })
    }
}

fn percent_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Captures draft identity before an async attachment read so concurrent edits,
/// target switches, or a newly held send abort stale navigation cleanly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingPlanReadSnapshot {
    pub read_generation: u64,
    pub environment_id: EnvironmentId,
    pub target_key: String,
    pub project_id: ProjectId,
    pub prompt: String,
    pub attachment_ids: Vec<String>,
}

/// Outcome of triggering the `"Preview multi-thread plan"` action.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComposerPlanTriggerOutcome {
    IgnoredDisabledOrStale,
    Rejected {
        reason: PlanSourceError,
        toast_message: String,
    },
    Navigate(PlanPreviewNavigation),
}

/// Stateful controller enforcing all P0 composer plan preview invariants.
#[derive(Clone, Debug, Default)]
pub struct ComposerPlanActionController {
    read_generation: u64,
}

impl ComposerPlanActionController {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn view(input: &ComposerPlanActionInput) -> ComposerPlanActionView {
        let label = translate(input.locale, MessageKey::PreviewMultiThreadPlan).to_string();
        let has_plan_content = input.attachments.iter().any(is_composer_plan_file)
            || !strip_inline_context_references(&input.prompt)
                .trim()
                .is_empty();
        let visible = input.route_kind == ComposerRouteKind::Draft;
        let disabled = !visible
            || input.hidden_thread
            || input.active_project_id.is_none()
            || input.composer_send_held
            || input.is_send_busy
            || input.voice_transcription_active
            || !has_plan_content;
        ComposerPlanActionView {
            visible,
            disabled,
            position: ComposerActionPosition::BeforeSubmit,
            icon: "workflow".to_string(),
            tooltip_text: label.clone(),
            label,
            tooltip_wrapper_role: "group".to_string(),
            tooltip_wrapper_tab_index: disabled.then_some(0),
        }
    }

    /// Begins a read operation if enabled, returning a snapshot for post-read race validation.
    pub fn begin_read(&mut self, input: &ComposerPlanActionInput) -> Option<PendingPlanReadSnapshot> {
        let view = Self::view(input);
        if view.disabled {
            return None;
        }
        let project_id = input.active_project_id.clone()?;
        self.read_generation += 1;
        Some(PendingPlanReadSnapshot {
            read_generation: self.read_generation,
            environment_id: input.environment_id.clone(),
            target_key: input.target_key.clone(),
            project_id,
            prompt: input.prompt.clone(),
            attachment_ids: input.attachments.iter().map(|a| a.id.clone()).collect(),
        })
    }

    /// Completes a read started by [`Self::begin_read`], validating against the latest composer state.
    pub fn finish_read(
        &self,
        snapshot: &PendingPlanReadSnapshot,
        current_input: &ComposerPlanActionInput,
        mounted: bool,
        resolved: Result<String, PlanSourceError>,
        import_store: &mut PlanImportStore,
        now_ms: u64,
    ) -> ComposerPlanTriggerOutcome {
        let current_view = Self::view(current_input);
        let current_ids: Vec<&str> = current_input
            .attachments
            .iter()
            .map(|a| a.id.as_str())
            .collect();
        let snapshot_ids: Vec<&str> = snapshot.attachment_ids.iter().map(String::as_str).collect();

        if snapshot.read_generation != self.read_generation
            || !mounted
            || current_input.hidden_thread
            || current_view.disabled
            || current_input.environment_id != snapshot.environment_id
            || current_input.target_key != snapshot.target_key
            || current_input.active_project_id.as_ref() != Some(&snapshot.project_id)
            || current_input.prompt != snapshot.prompt
            || current_ids != snapshot_ids
        {
            return ComposerPlanTriggerOutcome::IgnoredDisabledOrStale;
        }

        match resolved {
            Err(reason) => ComposerPlanTriggerOutcome::Rejected {
                reason,
                toast_message: reason.localized_message(current_input.locale).to_string(),
            },
            Ok(source) => {
                if source.len() > MAX_PLAN_SOURCE_UTF8_BYTES {
                    let reason = PlanSourceError::TooLarge;
                    return ComposerPlanTriggerOutcome::Rejected {
                        reason,
                        toast_message: reason.localized_message(current_input.locale).to_string(),
                    };
                }
                if source.trim().is_empty() {
                    let reason = PlanSourceError::Empty;
                    return ComposerPlanTriggerOutcome::Rejected {
                        reason,
                        toast_message: reason.localized_message(current_input.locale).to_string(),
                    };
                }
                let token = import_store.stage(
                    StagedPlanImport {
                        environment_id: snapshot.environment_id.clone(),
                        project_id: snapshot.project_id.clone(),
                        source,
                        origin: "composer-draft".to_string(),
                    },
                    now_ms,
                );
                match PlanPreviewNavigation::build(
                    snapshot.environment_id.clone(),
                    snapshot.project_id.clone(),
                    token,
                ) {
                    Ok(nav) => ComposerPlanTriggerOutcome::Navigate(nav),
                    Err(_) => ComposerPlanTriggerOutcome::IgnoredDisabledOrStale,
                }
            }
        }
    }

    /// Synchronous convenience entry point for immediate resolution + staging.
    pub fn trigger(
        &mut self,
        input: &ComposerPlanActionInput,
        import_store: &mut PlanImportStore,
        now_ms: u64,
    ) -> ComposerPlanTriggerOutcome {
        let Some(snapshot) = self.begin_read(input) else {
            return ComposerPlanTriggerOutcome::IgnoredDisabledOrStale;
        };
        let resolved =
            resolve_composer_plan_source(&input.prompt, &input.attachments, MAX_PLAN_SOURCE_UTF8_BYTES);
        self.finish_read(&snapshot, input, true, resolved, import_store, now_ms)
    }
}

#[cfg(test)]
mod tests {
    use canicode_protocol::environment::ScopedProjectRef;

    use super::*;

    fn env(s: &str) -> EnvironmentId {
        EnvironmentId::new(s).expect("env")
    }

    fn proj(s: &str) -> ProjectId {
        ProjectId::new(s).expect("proj")
    }

    fn base_input() -> ComposerPlanActionInput {
        ComposerPlanActionInput {
            route_kind: ComposerRouteKind::Draft,
            environment_id: env("env-local"),
            active_project_id: Some(proj("proj-canicode")),
            target_key: "draft-1".to_string(),
            prompt: String::new(),
            attachments: Vec::new(),
            composer_send_held: false,
            is_send_busy: false,
            voice_transcription_active: false,
            hidden_thread: false,
            locale: Locale::En,
        }
    }

    #[test]
    fn resolves_84594_char_large_paste_attachment_and_stages_opaque_token_without_url_leak() {
        let golden = include_str!("../../../canicode-plan/tests/fixtures/26-thread-plan.txt");
        assert_eq!(golden.encode_utf16().count(), 84_594);
        assert!(golden.len() >= LARGE_PASTE_ATTACHMENT_THRESHOLD_BYTES);

        let att_id = "paste-1";
        let ctx_id = to_kind_scoped_composer_context_id("file", att_id);
        let mut input = base_input();
        // Composer inserts a chip reference padded with spaces for >=32 KiB pastes.
        input.prompt = format!("  [pasted-text.txt](t3-context://v1/file/{ctx_id})  ");
        input
            .attachments
            .push(ComposerFileAttachment::pasted_text(att_id, "pasted-text.txt", golden));

        let mut controller = ComposerPlanActionController::new();
        let mut store = PlanImportStore::new();
        let outcome = controller.trigger(&input, &mut store, 1_000);
        let ComposerPlanTriggerOutcome::Navigate(nav) = outcome else {
            panic!("expected navigation, got {outcome:?}");
        };

        // URL carries only opaque token, zero raw plan text.
        assert!(nav.route_path.starts_with("/execution-plans?env=env-local&project=proj-canicode&importToken="));
        assert!(is_opaque_import_token(&nav.import_token));
        assert!(!nav.route_path.contains("Section A"));
        assert!(!nav.route_path.contains("Thread 1"));

        let scope = ScopedProjectRef {
            environment_id: env("env-local"),
            project_id: proj("proj-canicode"),
        };
        let staged = store
            .consume(&nav.import_token, &scope, 1_050)
            .expect("consume staged plan");
        assert_eq!(staged.source, golden);
        // One-time consumption.
        assert!(store.consume(&nav.import_token, &scope, 1_060).is_none());
    }

    #[test]
    fn resolves_md_and_txt_attachments_without_chip_text() {
        for (name, content) in [
            ("plan.md", "## Section A\nRésumé\n".to_string()),
            ("PLAN.TXT", "é".repeat(262_144)), // exact 524,288 UTF-8 bytes
        ] {
            let att_id = "file-42";
            let ctx_id = to_kind_scoped_composer_context_id("file", att_id);
            let mut input = base_input();
            input.prompt = format!(" [{name}](t3-context://v1/file/{ctx_id}) ");
            input.attachments.push(ComposerFileAttachment::selected_file(
                att_id,
                name,
                content.as_bytes().to_vec(),
            ));

            let resolved =
                resolve_composer_plan_source(&input.prompt, &input.attachments, MAX_PLAN_SOURCE_UTF8_BYTES)
                    .expect("valid plan file");
            assert_eq!(resolved, content);
        }
    }

    #[test]
    fn rejects_524289_byte_utf8_and_invalid_utf8_without_navigating() {
        // 524,289 bytes (262,144 * 2-byte 'é' + 1-byte 'x' = 524,289)
        let mut oversized = "é".repeat(262_144);
        oversized.push('x');
        assert_eq!(oversized.len(), 524_289);

        let mut input = base_input();
        input.attachments.push(ComposerFileAttachment::selected_file(
            "big",
            "plan.txt",
            oversized.into_bytes(),
        ));

        let mut controller = ComposerPlanActionController::new();
        let mut store = PlanImportStore::new();
        let outcome = controller.trigger(&input, &mut store, 100);
        assert_eq!(
            outcome,
            ComposerPlanTriggerOutcome::Rejected {
                reason: PlanSourceError::TooLarge,
                toast_message: "The plan exceeds 512 KiB. Shorten it and try again.".to_string(),
            }
        );
        assert!(store.is_empty());

        // Invalid UTF-8 bytes [0xc3, 0x28]
        let mut bad_input = base_input();
        bad_input.attachments.push(ComposerFileAttachment::selected_file(
            "bad",
            "plan.md",
            vec![0xc3, 0x28],
        ));
        let bad_outcome = controller.trigger(&bad_input, &mut store, 200);
        assert_eq!(
            bad_outcome,
            ComposerPlanTriggerOutcome::Rejected {
                reason: PlanSourceError::InvalidUtf8,
                toast_message: "Could not read the file as UTF-8.".to_string(),
            }
        );
        assert!(store.is_empty());
    }

    #[test]
    fn disables_during_send_held_send_busy_and_voice_transcription_and_keeps_tooltip_discoverable() {
        let mut empty_input = base_input();
        let empty_view = ComposerPlanActionController::view(&empty_input);
        assert!(empty_view.visible);
        assert!(empty_view.disabled);
        assert_eq!(empty_view.label, "Preview multi-thread plan");
        assert_eq!(empty_view.tooltip_text, "Preview multi-thread plan");
        assert_eq!(empty_view.tooltip_wrapper_role, "group");
        assert_eq!(empty_view.tooltip_wrapper_tab_index, Some(0));

        // Add valid prompt text -> enabled, wrapper tabIndex removed.
        empty_input.prompt = "## Section A\n".to_string();
        let enabled_view = ComposerPlanActionController::view(&empty_input);
        assert!(!enabled_view.disabled);
        assert_eq!(enabled_view.tooltip_wrapper_tab_index, None);

        // 1. composer_send_held disables and preserves tooltip discoverability.
        let mut held = empty_input.clone();
        held.composer_send_held = true;
        let held_view = ComposerPlanActionController::view(&held);
        assert!(held_view.disabled);
        assert_eq!(held_view.tooltip_text, "Preview multi-thread plan");
        assert_eq!(held_view.tooltip_wrapper_tab_index, Some(0));

        // 2. is_send_busy disables and preserves tooltip discoverability.
        let mut busy = empty_input.clone();
        busy.is_send_busy = true;
        let busy_view = ComposerPlanActionController::view(&busy);
        assert!(busy_view.disabled);
        assert_eq!(busy_view.tooltip_wrapper_tab_index, Some(0));

        // 3. voice_transcription_active disables and preserves tooltip discoverability.
        let mut voice = empty_input.clone();
        voice.voice_transcription_active = true;
        let voice_view = ComposerPlanActionController::view(&voice);
        assert!(voice_view.disabled);
        assert_eq!(voice_view.tooltip_wrapper_tab_index, Some(0));

        // 4. Async read completion aborts cleanly if send becomes held while reading.
        let mut controller = ComposerPlanActionController::new();
        let mut store = PlanImportStore::new();
        let snap = controller.begin_read(&empty_input).expect("read started");
        let abort_outcome = controller.finish_read(
            &snap,
            &held,
            true,
            Ok("## Section A\n".to_string()),
            &mut store,
            500,
        );
        assert_eq!(abort_outcome, ComposerPlanTriggerOutcome::IgnoredDisabledOrStale);
        assert!(store.is_empty());
    }

    #[test]
    fn preview_button_renders_localized_label_across_all_11_locales() {
        for locale in Locale::ALL {
            let mut input = base_input();
            input.locale = locale;
            let view = ComposerPlanActionController::view(&input);
            assert!(!view.label.trim().is_empty());
            assert_eq!(view.label, view.tooltip_text);
            if locale == Locale::En {
                assert_eq!(view.label, "Preview multi-thread plan");
            }
        }
    }

    #[test]
    fn ignores_non_plan_attachments_and_hides_button_on_existing_threads() {
        let mut input = base_input();
        input.attachments.push(ComposerFileAttachment::selected_file(
            "img-1",
            "screenshot.png",
            vec![0x89, 0x50, 0x4e, 0x47],
        ));
        let view = ComposerPlanActionController::view(&input);
        assert!(view.visible);
        assert!(view.disabled, "non-.md/.txt attachment must not enable plan preview");

        let mut existing = base_input();
        existing.route_kind = ComposerRouteKind::ExistingThread;
        existing.prompt = "## Section A\n".to_string();
        let existing_view = ComposerPlanActionController::view(&existing);
        assert!(!existing_view.visible);
        assert!(existing_view.disabled);
    }

    #[test]
    fn async_finish_read_rejects_cross_environment_switch_oversized_source_and_hidden_thread() {
        let mut input_a = base_input();
        input_a.prompt = "## Section A\n".to_string();

        let mut controller = ComposerPlanActionController::new();
        let mut store = PlanImportStore::new();
        let snap = controller.begin_read(&input_a).expect("read started in env A");

        // Changing only environment_id must abort async completion so A's plan never stages under B.
        let mut input_b = input_a.clone();
        input_b.environment_id = env("env-remote-b");
        assert_eq!(
            controller.finish_read(
                &snap,
                &input_b,
                true,
                Ok("## Section A\n".to_string()),
                &mut store,
                100,
            ),
            ComposerPlanTriggerOutcome::IgnoredDisabledOrStale
        );
        assert!(store.is_empty());

        // Async finish_read must still enforce the 512 KiB (524,288-byte) ceiling.
        let oversized = "x".repeat(524_289);
        assert_eq!(
            controller.finish_read(&snap, &input_a, true, Ok(oversized), &mut store, 200),
            ComposerPlanTriggerOutcome::Rejected {
                reason: PlanSourceError::TooLarge,
                toast_message: "The plan exceeds 512 KiB. Shorten it and try again.".to_string(),
            }
        );
        assert!(store.is_empty());

        // Hidden draft thread must render disabled in view() so it never looks actionable.
        let mut hidden = input_a.clone();
        hidden.hidden_thread = true;
        let hidden_view = ComposerPlanActionController::view(&hidden);
        assert!(hidden_view.disabled);
        assert_eq!(hidden_view.tooltip_wrapper_tab_index, Some(0));
    }

    #[test]
    fn context_chip_scanner_stays_linear_on_512kib_unclosed_brackets() {
        let mut input = base_input();
        input.prompt = "[".repeat(MAX_PLAN_SOURCE_UTF8_BYTES);
        let view = ComposerPlanActionController::view(&input);
        assert!(!view.disabled);
    }
}
