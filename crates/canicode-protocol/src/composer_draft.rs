use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fmt;

use serde::de;
use serde::{Deserialize, Deserializer, Serialize};

use crate::environment::{ScopedThreadRef, ThreadEnvMode};
use crate::primitives::{
    EnvironmentId, ExtraFields, GuestMessageId, GuestShareId, IsoDateTime, ModelSelection,
    OptionalNullable, PositiveInt, ProjectId, ProviderInteractionMode, RuntimeMode, ThreadId,
    TrimmedNonEmptyString, TurnItemId, cmp_js_utf16, js_utf16_len, serde_helpers,
};

pub const MAX_SYNCED_COMPOSER_DRAFTS: usize = 500;
pub const MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES: usize = 256 * 1024;
pub const COMPOSER_DRAFT_TOMBSTONE_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1_000;
pub const COMPOSER_DRAFT_SYNC_BATCH_LIMIT: usize = 100;
pub const PROVIDER_SEND_TURN_MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
pub const PROVIDER_SEND_TURN_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
pub const COMPOSER_CONTEXT_MAX_RECORDS: usize = 200;

/// Synced composer draft key (`1..=256` chars, non-empty).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct SyncedComposerDraftKey(String);

impl SyncedComposerDraftKey {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if raw.is_empty() || js_utf16_len(&raw) > 256 {
            return Err("SyncedComposerDraftKey must be 1..=256 characters");
        }
        Ok(Self(raw))
    }

    pub fn existing_thread(environment_id: &EnvironmentId, thread_id: &ThreadId) -> Result<Self, &'static str> {
        Self::new(format!(
            "thread:{}:{}",
            environment_id.as_str(),
            thread_id.as_str()
        ))
    }

    pub fn new_thread(draft_id: &str) -> Result<Self, &'static str> {
        Self::new(format!("new:{draft_id}"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SyncedComposerDraftKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for SyncedComposerDraftKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

fn is_valid_attachment_or_context_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct ChatAttachmentId(String);

impl ChatAttachmentId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if !is_valid_attachment_or_context_id(&trimmed) {
            return Err("invalid ChatAttachmentId");
        }
        Ok(Self(trimmed))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for ChatAttachmentId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SnapShotSourceKind {
    #[serde(rename = "snap-shot")]
    SnapShot,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapShotSource {
    pub kind: SnapShotSourceKind,
    pub captured_at: IsoDateTime,
    pub app_name: TrimmedNonEmptyString,
    pub window_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accessible_text: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accessibility: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_identifier: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_icon_data_url: Option<TrimmedNonEmptyString>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum PastedTextAttachmentSource {
    #[serde(rename = "pasted-text")]
    PastedText {},
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SyncedComposerDraftAttachmentSource {
    SnapShot(SnapShotSource),
    PastedText(PastedTextAttachmentSource),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatImageAttachment {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: ChatAttachmentId,
    pub name: TrimmedNonEmptyString,
    pub mime_type: TrimmedNonEmptyString,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SnapShotSource>,
}

impl<'de> Deserialize<'de> for ChatImageAttachment {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            #[serde(rename = "type")]
            kind: String,
            id: ChatAttachmentId,
            name: TrimmedNonEmptyString,
            mime_type: TrimmedNonEmptyString,
            size_bytes: u64,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            source: Option<SnapShotSource>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.kind != "image" {
            return Err(de::Error::custom("ChatImageAttachment requires type = 'image'"));
        }
        if js_utf16_len(raw.name.as_str()) > 255
            || js_utf16_len(raw.mime_type.as_str()) > 100
            || !raw.mime_type.as_str().to_ascii_lowercase().starts_with("image/")
            || raw.size_bytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
        {
            return Err(de::Error::custom("invalid ChatImageAttachment field bounds"));
        }
        Ok(Self {
            kind: raw.kind,
            id: raw.id,
            name: raw.name,
            mime_type: raw.mime_type,
            size_bytes: raw.size_bytes,
            source: raw.source,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatFileAttachment {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: ChatAttachmentId,
    pub name: TrimmedNonEmptyString,
    pub mime_type: TrimmedNonEmptyString,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PastedTextAttachmentSource>,
}

impl<'de> Deserialize<'de> for ChatFileAttachment {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            #[serde(rename = "type")]
            kind: String,
            id: ChatAttachmentId,
            name: TrimmedNonEmptyString,
            mime_type: TrimmedNonEmptyString,
            size_bytes: u64,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            source: Option<PastedTextAttachmentSource>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.kind != "file" {
            return Err(de::Error::custom("ChatFileAttachment requires type = 'file'"));
        }
        if js_utf16_len(raw.name.as_str()) > 255
            || js_utf16_len(raw.mime_type.as_str()) > 100
            || raw.size_bytes < 1
            || raw.size_bytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES
        {
            return Err(de::Error::custom("invalid ChatFileAttachment field bounds"));
        }
        Ok(Self {
            kind: raw.kind,
            id: raw.id,
            name: raw.name,
            mime_type: raw.mime_type,
            size_bytes: raw.size_bytes,
            source: raw.source,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUnknownAttachment {
    #[serde(rename = "type")]
    pub kind: TrimmedNonEmptyString,
    pub id: ChatAttachmentId,
    pub name: TrimmedNonEmptyString,
    pub mime_type: TrimmedNonEmptyString,
    pub size_bytes: u64,
}

/// Forward-compatible chat attachment union: known `"image"`/`"file"` fail strictly if broken;
/// unknown `type` values decode as `Unknown`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ChatAttachment {
    Image(ChatImageAttachment),
    File(ChatFileAttachment),
    Unknown(ChatUnknownAttachment),
}

impl<'de> Deserialize<'de> for ChatAttachment {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        let kind = value
            .get("type")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| de::Error::missing_field("type"))?;
        match kind {
            "image" => serde_json::from_value(value)
                .map(Self::Image)
                .map_err(de::Error::custom),
            "file" => serde_json::from_value(value)
                .map(Self::File)
                .map_err(de::Error::custom),
            _ => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct RawUnknown {
                    #[serde(rename = "type")]
                    kind: TrimmedNonEmptyString,
                    id: ChatAttachmentId,
                    name: TrimmedNonEmptyString,
                    mime_type: TrimmedNonEmptyString,
                    size_bytes: u64,
                }
                let raw: RawUnknown = serde_json::from_value(value).map_err(de::Error::custom)?;
                if matches!(raw.kind.as_str(), "image" | "file") {
                    return Err(de::Error::custom(
                        "ChatUnknownAttachment.type must not trim to a known attachment type ('image' or 'file')",
                    ));
                }
                if js_utf16_len(raw.kind.as_str()) > 50
                    || js_utf16_len(raw.name.as_str()) > 255
                    || js_utf16_len(raw.mime_type.as_str()) > 100
                {
                    return Err(de::Error::custom("invalid ChatUnknownAttachment bounds"));
                }
                Ok(Self::Unknown(ChatUnknownAttachment {
                    kind: raw.kind,
                    id: raw.id,
                    name: raw.name,
                    mime_type: raw.mime_type,
                    size_bytes: raw.size_bytes,
                }))
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestMessageAttribution {
    pub guest_message_id: GuestMessageId,
    pub name: TrimmedNonEmptyString,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_id: Option<GuestShareId>,
}

const KNOWN_CONTEXT_KINDS: [&str; 11] = [
    "image",
    "file",
    "terminal",
    "element",
    "preview-annotation",
    "review-comment",
    "mention",
    "skill",
    "thread",
    "environment",
    "response",
];

fn is_valid_context_kind(kind: &str) -> bool {
    let bytes = kind.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 40
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Structured context record on a user message (known kinds + forward-compatible unknown kind).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ComposerContextRecord {
    Known(KnownComposerContextRecord),
    Unknown(UnknownContextRecord),
}

impl ComposerContextRecord {
    pub fn context_id(&self) -> &str {
        match self {
            Self::Known(k) => k.context_id(),
            Self::Unknown(u) => u.context_id.as_str(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum KnownComposerContextRecord {
    #[serde(rename = "image", rename_all = "camelCase")]
    Image {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        attachment_id: ChatAttachmentId,
        name: TrimmedNonEmptyString,
        mime_type: TrimmedNonEmptyString,
        size_bytes: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<SnapShotSource>,
    },
    #[serde(rename = "file", rename_all = "camelCase")]
    File {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        attachment_id: ChatAttachmentId,
        name: TrimmedNonEmptyString,
        mime_type: TrimmedNonEmptyString,
        size_bytes: u64,
    },
    #[serde(rename = "terminal", rename_all = "camelCase")]
    Terminal {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        terminal_id: TrimmedNonEmptyString,
        terminal_label: TrimmedNonEmptyString,
        line_start: u64,
        line_end: u64,
        text: String,
    },
    #[serde(rename = "element", rename_all = "camelCase")]
    Element {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        page_url: String,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        page_title: Option<String>,
        tag_name: TrimmedNonEmptyString,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        selector: Option<String>,
        html_preview: String,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        component_name: Option<String>,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        source: Option<serde_json::Value>,
        styles: String,
    },
    #[serde(rename = "preview-annotation", rename_all = "camelCase")]
    PreviewAnnotation {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        annotation_id: String,
        page_url: String,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        page_title: Option<String>,
        comment: String,
        target_summary: String,
        style_changes: Vec<String>,
        #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
        extra: ExtraFields,
    },
    #[serde(rename = "review-comment", rename_all = "camelCase")]
    ReviewComment {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        section_id: String,
        section_title: String,
        file_path: String,
        start_index: u64,
        end_index: u64,
        range_label: String,
        text: String,
        diff: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fence_language: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pull_request: Option<serde_json::Value>,
    },
    #[serde(rename = "mention", rename_all = "camelCase")]
    Mention {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        path: String,
    },
    #[serde(rename = "skill", rename_all = "camelCase")]
    Skill {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        name: TrimmedNonEmptyString,
    },
    #[serde(rename = "thread", rename_all = "camelCase")]
    Thread {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        environment_id: EnvironmentId,
        thread_id: ThreadId,
        title: String,
    },
    #[serde(rename = "environment", rename_all = "camelCase")]
    Environment {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        environment_id: EnvironmentId,
    },
    #[serde(rename = "response", rename_all = "camelCase")]
    Response {
        version: u32,
        context_id: ChatAttachmentId,
        label: String,
        citation: serde_json::Value,
        item_id: TurnItemId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagents: Option<Vec<serde_json::Value>>,
    },
}

impl KnownComposerContextRecord {
    pub fn context_id(&self) -> &str {
        match self {
            Self::Image { context_id, .. }
            | Self::File { context_id, .. }
            | Self::Terminal { context_id, .. }
            | Self::Element { context_id, .. }
            | Self::PreviewAnnotation { context_id, .. }
            | Self::ReviewComment { context_id, .. }
            | Self::Mention { context_id, .. }
            | Self::Skill { context_id, .. }
            | Self::Thread { context_id, .. }
            | Self::Environment { context_id, .. }
            | Self::Response { context_id, .. } => context_id.as_str(),
        }
    }

    fn validate(&self) -> Result<(), &'static str> {
        let version = match self {
            Self::Image { version, .. }
            | Self::File { version, .. }
            | Self::Terminal { version, .. }
            | Self::Element { version, .. }
            | Self::PreviewAnnotation { version, .. }
            | Self::ReviewComment { version, .. }
            | Self::Mention { version, .. }
            | Self::Skill { version, .. }
            | Self::Thread { version, .. }
            | Self::Environment { version, .. }
            | Self::Response { version, .. } => *version,
        };
        if version != 1 {
            return Err("ComposerContextRecord requires version = 1");
        }
        match self {
            Self::Terminal {
                line_start,
                line_end,
                ..
            } if line_end < line_start => {
                return Err("TerminalContextRecord requires lineEnd >= lineStart");
            }
            Self::ReviewComment {
                start_index,
                end_index,
                section_id,
                file_path,
                ..
            } if end_index < start_index || section_id.is_empty() || file_path.is_empty() => {
                return Err("invalid ReviewCommentContextRecord");
            }
            Self::Mention { path, .. } if path.is_empty() => {
                return Err("MentionContextRecord path must be non-empty");
            }
            _ => {}
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnknownContextRecord {
    pub version: u32,
    pub context_id: ChatAttachmentId,
    pub label: String,
    pub kind: TrimmedNonEmptyString,
    pub payload: serde_json::Value,
}

impl<'de> Deserialize<'de> for ComposerContextRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        let kind = value
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| de::Error::missing_field("kind"))?;
        if KNOWN_CONTEXT_KINDS.contains(&kind) {
            let known: KnownComposerContextRecord =
                serde_json::from_value(value).map_err(de::Error::custom)?;
            known.validate().map_err(de::Error::custom)?;
            Ok(Self::Known(known))
        } else {
            let unknown: UnknownContextRecord =
                serde_json::from_value(value).map_err(de::Error::custom)?;
            if unknown.version != 1
                || !is_valid_context_kind(unknown.kind.as_str())
                || canonical_json_value(&unknown.payload).len() > 64_000
            {
                return Err(de::Error::custom("invalid UnknownContextRecord"));
            }
            Ok(Self::Unknown(unknown))
        }
    }
}

/// Structured message context: drops undecodable records forward-compatibly and enforces unique contextIds.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationMessageContext {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guest: Option<GuestMessageAttribution>,
    pub records: Vec<ComposerContextRecord>,
}

impl<'de> Deserialize<'de> for OrchestrationMessageContext {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            version: u32,
            #[serde(default)]
            guest: Option<GuestMessageAttribution>,
            records: Vec<serde_json::Value>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.version != 1 {
            return Err(de::Error::custom(
                "OrchestrationMessageContext requires version = 1",
            ));
        }
        if raw.records.len() > COMPOSER_CONTEXT_MAX_RECORDS {
            return Err(de::Error::custom(
                "OrchestrationMessageContext exceeds 200 records",
            ));
        }
        let mut decoded = Vec::new();
        let mut seen_ids = BTreeSet::new();
        for item in raw.records {
            if let Ok(record) = serde_json::from_value::<ComposerContextRecord>(item) {
                if !seen_ids.insert(record.context_id().to_owned()) {
                    return Err(de::Error::custom(
                        "OrchestrationMessageContext contains duplicate contextId",
                    ));
                }
                decoded.push(record);
            }
        }
        Ok(Self {
            version: raw.version,
            guest: raw.guest,
            records: decoded,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncedComposerDraftAttachmentType {
    Image,
    File,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedComposerDraftAttachment {
    pub id: TrimmedNonEmptyString,
    #[serde(rename = "type")]
    pub kind: SyncedComposerDraftAttachmentType,
    pub name: TrimmedNonEmptyString,
    pub mime_type: TrimmedNonEmptyString,
    pub size_bytes: u64,
    pub attachment_id: TrimmedNonEmptyString,
    pub environment_id: EnvironmentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SyncedComposerDraftAttachmentSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uploaded_descriptor: Option<ChatImageAttachment>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedExistingThreadDraftTarget {
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DraftEnvironmentSelection {
    Auto,
    Manual,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftCheckoutPullRequest {
    pub url: String,
    pub branch: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedNewThreadDraftTarget {
    pub draft_id: TrimmedNonEmptyString,
    pub thread_id: ThreadId,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub logical_project_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub repository_key: Option<String>,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub environment_selection: Option<DraftEnvironmentSelection>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub load_balanced_environment_id: OptionalNullable<EnvironmentId>,
    pub env_mode: ThreadEnvMode,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub branch: Option<String>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub worktree_path: Option<String>,
    pub start_from_origin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub workspace_explicit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub checkout_pull_request: Option<DraftCheckoutPullRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub pull_request_reference: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub worktree_repositories: Option<Vec<String>>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncedComposerDraftKind {
    Thread,
    New,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedComposerDraftPayload {
    pub kind: SyncedComposerDraftKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_target: Option<SyncedExistingThreadDraftTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_target: Option<SyncedNewThreadDraftTarget>,
    pub prompt: String,
    pub attachments: Vec<SyncedComposerDraftAttachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<OrchestrationMessageContext>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub model_selection: OptionalNullable<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection_explicit: Option<bool>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub runtime_mode: OptionalNullable<RuntimeMode>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub interaction_mode: OptionalNullable<ProviderInteractionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fresh_context: Option<bool>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

impl<'de> Deserialize<'de> for SyncedComposerDraftPayload {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            kind: SyncedComposerDraftKind,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            thread_target: Option<SyncedExistingThreadDraftTarget>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            new_target: Option<SyncedNewThreadDraftTarget>,
            prompt: String,
            attachments: Vec<SyncedComposerDraftAttachment>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            context: Option<OrchestrationMessageContext>,
            #[serde(default)]
            model_selection: OptionalNullable<ModelSelection>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            model_selection_explicit: Option<bool>,
            #[serde(default)]
            runtime_mode: OptionalNullable<RuntimeMode>,
            #[serde(default)]
            interaction_mode: OptionalNullable<ProviderInteractionMode>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            fresh_context: Option<bool>,
            #[serde(flatten, default)]
            extra: ExtraFields,
        }
        let raw = Raw::deserialize(deserializer)?;
        match raw.kind {
            SyncedComposerDraftKind::Thread => {
                if raw.thread_target.is_none() || raw.new_target.is_some() {
                    return Err(de::Error::custom(
                        "Existing-thread draft payload must provide threadTarget and omit newTarget.",
                    ));
                }
            }
            SyncedComposerDraftKind::New => {
                if raw.new_target.is_none() || raw.thread_target.is_some() {
                    return Err(de::Error::custom(
                        "New-thread draft payload must provide newTarget and omit threadTarget.",
                    ));
                }
            }
        }
        Ok(Self {
            kind: raw.kind,
            thread_target: raw.thread_target,
            new_target: raw.new_target,
            prompt: raw.prompt,
            attachments: raw.attachments,
            context: raw.context,
            model_selection: raw.model_selection,
            model_selection_explicit: raw.model_selection_explicit,
            runtime_mode: raw.runtime_mode,
            interaction_mode: raw.interaction_mode,
            fresh_context: raw.fresh_context,
            extra: raw.extra,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncedComposerDraftDeleteReason {
    Executed,
    Deleted,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedComposerDraftRecord {
    pub draft_key: SyncedComposerDraftKey,
    pub kind: SyncedComposerDraftKind,
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
    pub updated_at_ms: u64,
    pub origin_client_id: TrimmedNonEmptyString,
    pub deleted_at_ms: Option<u64>,
    pub deleted_reason: Option<SyncedComposerDraftDeleteReason>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub promoted_to: OptionalNullable<ScopedThreadRef>,
    pub payload: Option<SyncedComposerDraftPayload>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

impl SyncedComposerDraftRecord {
    pub fn effective_timestamp_ms(&self) -> u64 {
        self.updated_at_ms.max(self.deleted_at_ms.unwrap_or(0))
    }

    pub fn is_scoped_to_environment(&self, environment_id: &EnvironmentId) -> bool {
        if &self.environment_id != environment_id {
            return false;
        }
        if let OptionalNullable::Value(promoted) = &self.promoted_to
            && &promoted.environment_id != environment_id
        {
            return false;
        }
        match self.kind {
            SyncedComposerDraftKind::Thread => {
                let Ok(expected_key) =
                    SyncedComposerDraftKey::existing_thread(environment_id, &self.thread_id)
                else {
                    return false;
                };
                if self.draft_key != expected_key {
                    return false;
                }
                if let Some(payload) = &self.payload {
                    if payload.kind != SyncedComposerDraftKind::Thread {
                        return false;
                    }
                    let Some(target) = &payload.thread_target else {
                        return false;
                    };
                    if &target.environment_id != environment_id || target.thread_id != self.thread_id
                    {
                        return false;
                    }
                }
            }
            SyncedComposerDraftKind::New => {
                if !self.draft_key.as_str().starts_with("new:") {
                    return false;
                }
                if let Some(payload) = &self.payload {
                    if payload.kind != SyncedComposerDraftKind::New {
                        return false;
                    }
                    let Some(target) = &payload.new_target else {
                        return false;
                    };
                    let Ok(expected_key) = SyncedComposerDraftKey::new_thread(target.draft_id.as_str())
                    else {
                        return false;
                    };
                    if &target.environment_id != environment_id || self.draft_key != expected_key {
                        return false;
                    }
                }
            }
        }
        if let Some(payload) = &self.payload
            && payload
                .attachments
                .iter()
                .any(|attachment| &attachment.environment_id != environment_id)
        {
            return false;
        }
        true
    }
}

impl<'de> Deserialize<'de> for SyncedComposerDraftRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            draft_key: SyncedComposerDraftKey,
            kind: SyncedComposerDraftKind,
            environment_id: EnvironmentId,
            thread_id: ThreadId,
            updated_at_ms: u64,
            origin_client_id: TrimmedNonEmptyString,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            deleted_at_ms: Option<u64>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            deleted_reason: Option<SyncedComposerDraftDeleteReason>,
            #[serde(default)]
            promoted_to: OptionalNullable<ScopedThreadRef>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            payload: Option<SyncedComposerDraftPayload>,
            #[serde(flatten, default)]
            extra: ExtraFields,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.deleted_at_ms.is_none() {
            if raw.deleted_reason.is_some() || raw.payload.is_none() {
                return Err(de::Error::custom(
                    "Active draft record must have payload and null deletedReason.",
                ));
            }
            if raw.payload.as_ref().map(|p| p.kind) != Some(raw.kind) {
                return Err(de::Error::custom(
                    "Active draft record kind must match payload kind.",
                ));
            }
        } else if raw.deleted_reason.is_none() || raw.payload.is_some() {
            return Err(de::Error::custom(
                "Tombstone draft record must have deletedReason and null payload.",
            ));
        }
        Ok(Self {
            draft_key: raw.draft_key,
            kind: raw.kind,
            environment_id: raw.environment_id,
            thread_id: raw.thread_id,
            updated_at_ms: raw.updated_at_ms,
            origin_client_id: raw.origin_client_id,
            deleted_at_ms: raw.deleted_at_ms,
            deleted_reason: raw.deleted_reason,
            promoted_to: raw.promoted_to,
            payload: raw.payload,
            extra: raw.extra,
        })
    }
}

/// Formats an IEEE-754 `f64` identically to ECMAScript `Number::toString(10)` / `JSON.stringify`.
fn format_js_f64(value: f64) -> String {
    if !value.is_finite() {
        return "null".to_owned();
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    if value < 0.0 {
        return format!("-{}", format_js_f64(-value));
    }
    let sci = format!("{value:e}");
    let Some((mantissa, exp_str)) = sci.split_once('e') else {
        return value.to_string();
    };
    let exp: i32 = exp_str.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(|&c| c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1;
    if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        format!("{}.{}", &digits[..split], &digits[split..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let sign = if n > 0 { '+' } else { '-' };
        let abs_exp = (n - 1).abs();
        if k == 1 {
            format!("{digits}e{sign}{abs_exp}")
        } else {
            format!("{}.{}e{sign}{abs_exp}", &digits[..1], &digits[1..])
        }
    }
}

fn format_js_json_number(num: &serde_json::Number) -> String {
    const MAX_SAFE_INT_I64: i64 = 9_007_199_254_740_991;
    const MAX_SAFE_INT_U64: u64 = 9_007_199_254_740_991;
    if let Some(i) = num.as_i64()
        && (-MAX_SAFE_INT_I64..=MAX_SAFE_INT_I64).contains(&i)
    {
        return i.to_string();
    }
    if let Some(u) = num.as_u64()
        && u <= MAX_SAFE_INT_U64
    {
        return u.to_string();
    }
    num.as_f64()
        .map_or_else(|| num.to_string(), format_js_f64)
}

/// Canonical JSON with JavaScript UTF-16 key ordering and ECMAScript number formatting,
/// matching `packages/contracts/src/composerDraft.ts:canonicalJson`.
pub fn canonical_json_value(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical_json_value).collect();
            format!("[{}]", inner.join(","))
        }
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| cmp_js_utf16(a.as_str(), b.as_str()));
            let inner: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let key_json = serde_json::to_string(k).expect("string key serializes");
                    format!("{key_json}:{}", canonical_json_value(&map[k]))
                })
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        serde_json::Value::Number(num) => format_js_json_number(num),
        primitive => serde_json::to_string(primitive).expect("primitive serializes"),
    }
}

/// Deterministic total order matching `composerDraft.ts`: timestamp > tombstone > originClientId > canonical JSON.
pub fn compare_composer_draft_records(
    left: &SyncedComposerDraftRecord,
    right: &SyncedComposerDraftRecord,
) -> Ordering {
    let ts_cmp = left
        .effective_timestamp_ms()
        .cmp(&right.effective_timestamp_ms());
    if ts_cmp != Ordering::Equal {
        return ts_cmp;
    }
    let del_cmp = left.deleted_at_ms.is_some().cmp(&right.deleted_at_ms.is_some());
    if del_cmp != Ordering::Equal {
        return del_cmp;
    }
    let client_cmp = cmp_js_utf16(
        left.origin_client_id.as_str(),
        right.origin_client_id.as_str(),
    );
    if client_cmp != Ordering::Equal {
        return client_cmp;
    }
    if left == right {
        return Ordering::Equal;
    }
    let left_val = serde_json::to_value(left).unwrap_or(serde_json::Value::Null);
    let right_val = serde_json::to_value(right).unwrap_or(serde_json::Value::Null);
    cmp_js_utf16(
        &canonical_json_value(&left_val),
        &canonical_json_value(&right_val),
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumedComposerDraft {
    pub draft_key: SyncedComposerDraftKey,
    pub max_updated_at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ComposerDraftsStreamEvent {
    #[serde(rename = "snapshot")]
    Snapshot {
        records: Vec<SyncedComposerDraftRecord>,
    },
    #[serde(rename = "delta")]
    Delta {
        records: Vec<SyncedComposerDraftRecord>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerDraftsSyncInput {
    pub records: Vec<SyncedComposerDraftRecord>,
}

impl<'de> Deserialize<'de> for ComposerDraftsSyncInput {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            records: Vec<SyncedComposerDraftRecord>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.records.len() > COMPOSER_DRAFT_SYNC_BATCH_LIMIT {
            return Err(de::Error::custom(
                "ComposerDraftsSyncInput exceeds batch limit of 100 records",
            ));
        }
        Ok(Self {
            records: raw.records,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerDraftsSyncResult {
    pub applied_keys: Vec<SyncedComposerDraftKey>,
    pub records: Vec<SyncedComposerDraftRecord>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ComposerDraftSyncOperation {
    #[serde(rename = "list")]
    List,
    #[serde(rename = "sync")]
    Sync,
    #[serde(rename = "mark-executed")]
    MarkExecuted,
    #[serde(rename = "decode")]
    Decode,
    #[serde(rename = "payload-too-large")]
    PayloadTooLarge,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum ComposerDraftSyncError {
    #[serde(rename = "ComposerDraftSyncError")]
    ComposerDraftSyncError {
        operation: ComposerDraftSyncOperation,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<serde_json::Value>,
    },
}

/// Keeps `PositiveInt` imported for downstream attachment/context range helpers if needed.
#[allow(dead_code)]
fn _positive_int_used(_: PositiveInt) {}
