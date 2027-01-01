use std::collections::BTreeMap;

use serde::de;
use serde::{Deserialize, Deserializer, Serialize};

use crate::auth::{ManagedPolicySummary, ServerAuthDescriptor};
use crate::environment::ExecutionEnvironmentDescriptor;
use crate::primitives::{
    ExtraFields, IsoDateTime, OptionalNullable, PositiveInt, ProjectId, ProviderInstanceId,
    ThreadId, TrimmedNonEmptyString, TurnItemId, is_js_whitespace, is_valid_env_var_name,
    is_valid_uuid, js_utf16_len, serde_helpers,
};

/// Frozen terminal constants matching `contract-snapshot.v0.1.14.json`.
pub const TERMINAL_BRACKETED_PASTE_START: &str = "\u{001b}[200~";
pub const TERMINAL_BRACKETED_PASTE_END: &str = "\u{001b}[201~";
pub const TERMINAL_WRITE_MAX_LENGTH: usize = 65_536;
pub const TERMINAL_MAX_COLS: u16 = 1_000;
pub const TERMINAL_MAX_ROWS: u16 = 500;
pub const TERMINAL_HISTORY_SEQUENCE_STATE_MAX: u32 = (0xdbff << 3) | 6;

/// Frozen WebSocket RPC method constants for the v0.1.14 baseline and key bridge routes.
pub const WS_METHOD_SERVER_PROBE: &str = "server.probe";
pub const WS_METHOD_SERVER_GET_CONFIG: &str = "server.getConfig";
pub const WS_METHOD_SUBSCRIBE_SERVER_CONFIG: &str = "subscribeServerConfig";
pub const WS_METHOD_SUBSCRIBE_SERVER_LIFECYCLE: &str = "subscribeServerLifecycle";
pub const WS_METHOD_SUBSCRIBE_AUTH_ACCESS: &str = "subscribeAuthAccess";
pub const WS_METHOD_SUBSCRIBE_TERMINAL_METADATA: &str = "subscribeTerminalMetadata";
pub const WS_METHOD_TERMINAL_OPEN: &str = "terminal.open";
pub const WS_METHOD_TERMINAL_RESTART: &str = "terminal.restart";
pub const WS_METHOD_TERMINAL_ATTACH: &str = "terminal.attach";
pub const WS_METHOD_TERMINAL_OBSERVE: &str = "terminal.observe";
pub const WS_METHOD_TERMINAL_WRITE: &str = "terminal.write";
pub const WS_METHOD_TERMINAL_RESIZE: &str = "terminal.resize";
pub const WS_METHOD_TERMINAL_CLEAR: &str = "terminal.clear";
pub const WS_METHOD_TERMINAL_CLOSE: &str = "terminal.close";
pub const WS_METHOD_COMPOSER_DRAFTS_SUBSCRIBE: &str = "composerDrafts.subscribe";
pub const WS_METHOD_COMPOSER_DRAFTS_SYNC: &str = "composerDrafts.sync";
pub const WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND: &str = "orchestration.dispatchCommand";
pub const WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL: &str = "orchestration.subscribeShell";
pub const WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD: &str = "orchestration.subscribeThread";
pub const WS_METHOD_ORCHESTRATION_GET_THREAD_PROJECTION: &str =
    "orchestration.getThreadProjection";
pub const WS_METHOD_ORCHESTRATION_LAUNCH_THREAD: &str = "orchestration.launchThread";
pub const WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_ADMISSION_STATUS: &str =
    "orchestration.getPaperclipAdmissionStatus";
pub const WS_METHOD_ASSETS_CREATE_URL: &str = "assets.createUrl";
pub const WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL: &str = "attachments.createUploadUrl";

/// All 8 `executionPlans.*` WS RPC method names (7 bridge + `executionPlans.commissioning`).
pub const WS_METHOD_EXECUTION_PLANS_CONTEXT: &str = "executionPlans.context";
pub const WS_METHOD_EXECUTION_PLANS_LIST: &str = "executionPlans.list";
pub const WS_METHOD_EXECUTION_PLANS_GET: &str = "executionPlans.get";
pub const WS_METHOD_EXECUTION_PLANS_CHECK: &str = "executionPlans.check";
pub const WS_METHOD_EXECUTION_PLANS_PREPARE: &str = "executionPlans.prepare";
pub const WS_METHOD_EXECUTION_PLANS_DELETE: &str = "executionPlans.delete";
pub const WS_METHOD_EXECUTION_PLANS_SET_DEFAULTS: &str = "executionPlans.setDefaults";
pub const WS_METHOD_EXECUTION_PLANS_COMMISSIONING: &str = "executionPlans.commissioning";

pub const EXECUTION_PLANS_WS_METHODS: [&str; 8] = [
    WS_METHOD_EXECUTION_PLANS_CONTEXT,
    WS_METHOD_EXECUTION_PLANS_LIST,
    WS_METHOD_EXECUTION_PLANS_GET,
    WS_METHOD_EXECUTION_PLANS_CHECK,
    WS_METHOD_EXECUTION_PLANS_PREPARE,
    WS_METHOD_EXECUTION_PLANS_DELETE,
    WS_METHOD_EXECUTION_PLANS_SET_DEFAULTS,
    WS_METHOD_EXECUTION_PLANS_COMMISSIONING,
];

/// Baseline v0.1.14 WebSocket RPC methods frozen in `contract-snapshot.v0.1.14.json`.
pub const BASELINE_V0_1_14_WS_METHODS: [&str; 10] = [
    WS_METHOD_SERVER_GET_CONFIG,
    WS_METHOD_SUBSCRIBE_SERVER_CONFIG,
    WS_METHOD_SUBSCRIBE_TERMINAL_METADATA,
    WS_METHOD_TERMINAL_OPEN,
    WS_METHOD_TERMINAL_ATTACH,
    WS_METHOD_TERMINAL_OBSERVE,
    WS_METHOD_TERMINAL_WRITE,
    WS_METHOD_TERMINAL_RESIZE,
    WS_METHOD_TERMINAL_CLEAR,
    WS_METHOD_TERMINAL_CLOSE,
];

/// Effect RPC v4.2.0 request correlation ID (string or integer on the JSON wire).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RpcRequestId {
    String(String),
    Number(i64),
}

/// Effect RPC `Exit` failure cause reason (`_tag` discriminant).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum RpcCauseReason<E = serde_json::Value> {
    #[serde(rename = "Fail")]
    Fail { error: E },
    #[serde(rename = "Die")]
    Die { defect: serde_json::Value },
    #[serde(rename = "Interrupt", rename_all = "camelCase")]
    Interrupt {
        #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
        fiber_id: OptionalNullable<i64>,
    },
}

/// Effect RPC `ExitEncoded<A, E>` wire envelope (`_tag: "Success" | "Failure"`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum RpcExit<A = serde_json::Value, E = serde_json::Value> {
    #[serde(rename = "Success")]
    Success { value: A },
    #[serde(rename = "Failure")]
    Failure { cause: Vec<RpcCauseReason<E>> },
}

/// Transport-encoded RPC messages sent from client to server (`_tag` discriminant).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum RpcFromClient {
    #[serde(rename = "Request", rename_all = "camelCase")]
    Request {
        id: RpcRequestId,
        tag: String,
        payload: serde_json::Value,
        headers: Vec<(String, String)>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        is_notification: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        discard: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trace_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        span_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sampled: Option<bool>,
    },
    #[serde(rename = "Ack", rename_all = "camelCase")]
    Ack { request_id: RpcRequestId },
    #[serde(rename = "Interrupt", rename_all = "camelCase")]
    Interrupt { request_id: RpcRequestId },
    #[serde(rename = "Ping")]
    Ping {},
    #[serde(rename = "Eof")]
    Eof {},
}

/// Transport-encoded RPC messages sent from server to client (`_tag` discriminant).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "_tag")]
pub enum RpcFromServer {
    #[serde(rename = "Chunk", rename_all = "camelCase")]
    Chunk {
        request_id: RpcRequestId,
        values: Vec<serde_json::Value>,
    },
    #[serde(rename = "Exit", rename_all = "camelCase")]
    Exit {
        request_id: RpcRequestId,
        exit: RpcExit,
    },
    #[serde(rename = "Defect")]
    Defect { defect: serde_json::Value },
    #[serde(rename = "Pong")]
    Pong {},
    #[serde(rename = "ClientProtocolError", rename_all = "camelCase")]
    ClientProtocolError {
        error: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_ids: Option<Vec<RpcRequestId>>,
    },
    #[serde(rename = "Request", rename_all = "camelCase")]
    Request {
        id: RpcRequestId,
        tag: String,
        payload: serde_json::Value,
        headers: Vec<(String, String)>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        is_notification: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        discard: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trace_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        span_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sampled: Option<bool>,
    },
}

impl<'de> Deserialize<'de> for RpcFromServer {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "_tag")]
        enum Raw {
            #[serde(rename = "Chunk", rename_all = "camelCase")]
            Chunk {
                request_id: RpcRequestId,
                values: Vec<serde_json::Value>,
            },
            #[serde(rename = "Exit", rename_all = "camelCase")]
            Exit {
                request_id: RpcRequestId,
                exit: RpcExit,
            },
            #[serde(rename = "Defect")]
            Defect { defect: serde_json::Value },
            #[serde(rename = "Pong")]
            Pong {},
            #[serde(rename = "ClientProtocolError", rename_all = "camelCase")]
            ClientProtocolError {
                error: serde_json::Value,
                #[serde(default)]
                request_ids: Option<Vec<RpcRequestId>>,
            },
            #[serde(rename = "Request", rename_all = "camelCase")]
            Request {
                id: RpcRequestId,
                tag: String,
                payload: serde_json::Value,
                headers: Vec<(String, String)>,
                #[serde(default)]
                is_notification: Option<bool>,
                #[serde(default)]
                discard: Option<bool>,
                #[serde(default)]
                trace_id: Option<String>,
                #[serde(default)]
                span_id: Option<String>,
                #[serde(default)]
                sampled: Option<bool>,
            },
        }
        let raw = Raw::deserialize(deserializer)?;
        match raw {
            Raw::Chunk { request_id, values } => {
                if values.is_empty() {
                    return Err(de::Error::custom(
                        "RpcFromServer::Chunk values must be non-empty",
                    ));
                }
                Ok(Self::Chunk { request_id, values })
            }
            Raw::Exit { request_id, exit } => Ok(Self::Exit { request_id, exit }),
            Raw::Defect { defect } => Ok(Self::Defect { defect }),
            Raw::Pong {} => Ok(Self::Pong {}),
            Raw::ClientProtocolError { error, request_ids } => {
                Ok(Self::ClientProtocolError { error, request_ids })
            }
            Raw::Request {
                id,
                tag,
                payload,
                headers,
                is_notification,
                discard,
                trace_id,
                span_id,
                sampled,
            } => Ok(Self::Request {
                id,
                tag,
                payload,
                headers,
                is_notification,
                discard,
                trace_id,
                span_id,
                sampled,
            }),
        }
    }
}

/// Validates safe relative asset/upload URLs on their own server prefix (no schemes, `//`, or `..`).
pub fn is_safe_server_relative_url(value: &str, expected_prefix: &str) -> bool {
    if !value.starts_with(expected_prefix) || value.starts_with("//") || value.contains('\\') {
        return false;
    }
    let path_only = value.split(['?', '#']).next().unwrap_or("");
    !path_only
        .split('/')
        .any(|segment| segment == "." || segment == "..")
}

fn consume_dot_atom(s: &str) -> Option<&str> {
    if let Some(rest) = s.strip_prefix('.') {
        Some(rest)
    } else if s.len() >= 3
        && s.as_bytes()[0] == b'%'
        && s.as_bytes()[1] == b'2'
        && matches!(s.as_bytes()[2], b'e' | b'E')
    {
        Some(&s[3..])
    } else {
        None
    }
}

fn is_dot_or_encoded_dot_segment(s: &str) -> bool {
    if let Some(after1) = consume_dot_atom(s) {
        if after1.is_empty() {
            return true;
        }
        if let Some(after2) = consume_dot_atom(after1) {
            return after2.is_empty();
        }
    }
    false
}

/// Matches `assets.ts:AssetCreateUrlResult.relativeUrl`:
/// `/^\/api\/assets\/(?!\.{1,2}\/)[\w.-]+\/(?!(?:\.|%2[eE]){1,2}$)[^/\\?#\s]+$/u` (<= 4096 chars).
pub fn is_valid_asset_relative_url(value: &str) -> bool {
    if js_utf16_len(value) > 4096 {
        return false;
    }
    let Some(rest) = value.strip_prefix("/api/assets/") else {
        return false;
    };
    let Some((seg1, seg2)) = rest.split_once('/') else {
        return false;
    };
    if seg1.is_empty()
        || seg1 == "."
        || seg1 == ".."
        || !seg1
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return false;
    }
    if seg2.is_empty()
        || is_dot_or_encoded_dot_segment(seg2)
        || seg2
            .chars()
            .any(|c| matches!(c, '/' | '\\' | '?' | '#') || is_js_whitespace(c))
    {
        return false;
    }
    true
}

/// Matches `assets.ts:AttachmentCreateUploadUrlResult.relativeUrl`:
/// `/^\/api\/attachments\/upload\/(?!\.{1,2}$)[\w.-]+$/u` (<= 4096 chars).
pub fn is_valid_attachment_upload_relative_url(value: &str) -> bool {
    if js_utf16_len(value) > 4096 {
        return false;
    }
    let Some(token) = value.strip_prefix("/api/attachments/upload/") else {
        return false;
    };
    !token.is_empty()
        && token != "."
        && token != ".."
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub const ASSET_PATH_MAX_LENGTH: usize = 1_024;
pub const SOURCE_CONTROL_MEDIA_ASSET: &str = "github-media";

fn is_valid_native_app_id(value: &str) -> bool {
    js_utf16_len(value) <= 512
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_project_favicon_path(value: &str) -> bool {
    if js_utf16_len(value) > ASSET_PATH_MAX_LENGTH {
        return false;
    }
    let lower = value.to_ascii_lowercase();
    [
        ".avif", ".gif", ".icns", ".ico", ".jpeg", ".jpg", ".png", ".svg", ".webp",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

fn is_valid_environment_theme_id(value: &str) -> bool {
    if matches!(value, "system" | "light" | "dark") || !(1..=48).contains(&value.len()) {
        return false;
    }
    let bytes = value.as_bytes();
    (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub enum NativeAppIconReference {
    #[serde(rename = "app-id", rename_all = "camelCase")]
    AppId { app_id: TrimmedNonEmptyString },
    #[serde(rename = "display-name", rename_all = "camelCase")]
    DisplayName { display_name: TrimmedNonEmptyString },
    #[serde(rename = "app-path", rename_all = "camelCase")]
    AppPath { path: TrimmedNonEmptyString },
}

impl<'de> Deserialize<'de> for NativeAppIconReference {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "_tag")]
        enum Raw {
            #[serde(rename = "app-id", rename_all = "camelCase")]
            AppId { app_id: TrimmedNonEmptyString },
            #[serde(rename = "display-name", rename_all = "camelCase")]
            DisplayName { display_name: TrimmedNonEmptyString },
            #[serde(rename = "app-path", rename_all = "camelCase")]
            AppPath { path: TrimmedNonEmptyString },
        }
        match Raw::deserialize(deserializer)? {
            Raw::AppId { app_id } => {
                if !is_valid_native_app_id(app_id.as_str()) {
                    return Err(de::Error::custom("invalid native appId"));
                }
                Ok(Self::AppId { app_id })
            }
            Raw::DisplayName { display_name } => {
                if js_utf16_len(display_name.as_str()) > 160 {
                    return Err(de::Error::custom("native app displayName exceeds 160 chars"));
                }
                Ok(Self::DisplayName { display_name })
            }
            Raw::AppPath { path } => {
                if js_utf16_len(path.as_str()) > ASSET_PATH_MAX_LENGTH {
                    return Err(de::Error::custom("native app path exceeds 1024 chars"));
                }
                Ok(Self::AppPath { path })
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AssetDisposition {
    Inline,
    Attachment,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AttachmentOnlyDisposition {
    #[serde(rename = "attachment")]
    Attachment,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum McpAppRenderIntent {
    #[serde(rename = "mcp-app")]
    McpApp,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub enum AssetResource {
    #[serde(rename = "workspace-file", rename_all = "camelCase")]
    WorkspaceFile {
        thread_id: ThreadId,
        path: TrimmedNonEmptyString,
    },
    #[serde(rename = "media-file", rename_all = "camelCase")]
    MediaFile {
        thread_id: ThreadId,
        path: TrimmedNonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        disposition: Option<AttachmentOnlyDisposition>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_only: Option<bool>,
    },
    #[serde(rename = "draft-workspace-file", rename_all = "camelCase")]
    DraftWorkspaceFile {
        cwd: TrimmedNonEmptyString,
        path: TrimmedNonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        disposition: Option<AttachmentOnlyDisposition>,
    },
    #[serde(rename = "attachment", rename_all = "camelCase")]
    Attachment {
        attachment_id: TrimmedNonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_name: Option<TrimmedNonEmptyString>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mime_type: Option<TrimmedNonEmptyString>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        disposition: Option<AssetDisposition>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        render_intent: Option<McpAppRenderIntent>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mcp_app_document_id: Option<String>,
    },
    #[serde(rename = "tool-output-image", rename_all = "camelCase")]
    ToolOutputImage {
        thread_id: ThreadId,
        item_id: TurnItemId,
        index: u64,
    },
    #[serde(rename = "project-favicon", rename_all = "camelCase")]
    ProjectFavicon {
        cwd: TrimmedNonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<TrimmedNonEmptyString>,
    },
    #[serde(rename = "native-app-icon", rename_all = "camelCase")]
    NativeAppIcon { app: NativeAppIconReference },
    #[serde(rename = "environment-theme-background", rename_all = "camelCase")]
    EnvironmentThemeBackground { theme_id: String },
    #[serde(rename = "github-media", rename_all = "camelCase")]
    SourceControlMedia {
        cwd: TrimmedNonEmptyString,
        url: TrimmedNonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repository: Option<TrimmedNonEmptyString>,
    },
}

impl<'de> Deserialize<'de> for AssetResource {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "_tag")]
        enum Raw {
            #[serde(rename = "workspace-file", rename_all = "camelCase")]
            WorkspaceFile {
                thread_id: ThreadId,
                path: TrimmedNonEmptyString,
            },
            #[serde(rename = "media-file", rename_all = "camelCase")]
            MediaFile {
                thread_id: ThreadId,
                path: TrimmedNonEmptyString,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                disposition: Option<AttachmentOnlyDisposition>,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                host_only: Option<bool>,
            },
            #[serde(rename = "draft-workspace-file", rename_all = "camelCase")]
            DraftWorkspaceFile {
                cwd: TrimmedNonEmptyString,
                path: TrimmedNonEmptyString,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                disposition: Option<AttachmentOnlyDisposition>,
            },
            #[serde(rename = "attachment", rename_all = "camelCase")]
            Attachment {
                attachment_id: TrimmedNonEmptyString,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                file_name: Option<TrimmedNonEmptyString>,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                mime_type: Option<TrimmedNonEmptyString>,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                disposition: Option<AssetDisposition>,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                render_intent: Option<McpAppRenderIntent>,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                mcp_app_document_id: Option<String>,
            },
            #[serde(rename = "tool-output-image", rename_all = "camelCase")]
            ToolOutputImage {
                thread_id: ThreadId,
                item_id: TurnItemId,
                index: u64,
            },
            #[serde(rename = "project-favicon", rename_all = "camelCase")]
            ProjectFavicon {
                cwd: TrimmedNonEmptyString,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                path: Option<TrimmedNonEmptyString>,
            },
            #[serde(rename = "native-app-icon", rename_all = "camelCase")]
            NativeAppIcon { app: NativeAppIconReference },
            #[serde(rename = "environment-theme-background", rename_all = "camelCase")]
            EnvironmentThemeBackground { theme_id: String },
            #[serde(rename = "github-media", rename_all = "camelCase")]
            SourceControlMedia {
                cwd: TrimmedNonEmptyString,
                url: TrimmedNonEmptyString,
                #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                repository: Option<TrimmedNonEmptyString>,
            },
        }
        match Raw::deserialize(deserializer)? {
            Raw::WorkspaceFile { thread_id, path } => {
                if js_utf16_len(path.as_str()) > ASSET_PATH_MAX_LENGTH {
                    return Err(de::Error::custom("workspace-file path exceeds 1024 chars"));
                }
                Ok(Self::WorkspaceFile { thread_id, path })
            }
            Raw::MediaFile {
                thread_id,
                path,
                disposition,
                host_only,
            } => {
                if js_utf16_len(path.as_str()) > ASSET_PATH_MAX_LENGTH {
                    return Err(de::Error::custom("media-file path exceeds 1024 chars"));
                }
                if host_only == Some(false) {
                    return Err(de::Error::custom("media-file hostOnly must be true when present"));
                }
                Ok(Self::MediaFile {
                    thread_id,
                    path,
                    disposition,
                    host_only,
                })
            }
            Raw::DraftWorkspaceFile {
                cwd,
                path,
                disposition,
            } => {
                if js_utf16_len(cwd.as_str()) > ASSET_PATH_MAX_LENGTH
                    || js_utf16_len(path.as_str()) > ASSET_PATH_MAX_LENGTH
                {
                    return Err(de::Error::custom("draft-workspace-file path exceeds 1024 chars"));
                }
                Ok(Self::DraftWorkspaceFile {
                    cwd,
                    path,
                    disposition,
                })
            }
            Raw::Attachment {
                attachment_id,
                file_name,
                mime_type,
                disposition,
                render_intent,
                mcp_app_document_id,
            } => {
                if js_utf16_len(attachment_id.as_str()) > 256 {
                    return Err(de::Error::custom("attachmentId exceeds 256 chars"));
                }
                if let Some(f) = &file_name
                    && js_utf16_len(f.as_str()) > 255
                {
                    return Err(de::Error::custom("fileName exceeds 255 chars"));
                }
                if let Some(m) = &mime_type
                    && js_utf16_len(m.as_str()) > 100
                {
                    return Err(de::Error::custom("mimeType exceeds 100 chars"));
                }
                if let Some(doc_id) = &mcp_app_document_id
                    && !is_valid_uuid(doc_id, None)
                {
                    return Err(de::Error::custom("mcpAppDocumentId must be a valid UUID"));
                }
                Ok(Self::Attachment {
                    attachment_id,
                    file_name,
                    mime_type,
                    disposition,
                    render_intent,
                    mcp_app_document_id,
                })
            }
            Raw::ToolOutputImage {
                thread_id,
                item_id,
                index,
            } => Ok(Self::ToolOutputImage {
                thread_id,
                item_id,
                index,
            }),
            Raw::ProjectFavicon { cwd, path } => {
                if js_utf16_len(cwd.as_str()) > ASSET_PATH_MAX_LENGTH {
                    return Err(de::Error::custom("project-favicon cwd exceeds 1024 chars"));
                }
                if let Some(p) = &path
                    && !is_valid_project_favicon_path(p.as_str())
                {
                    return Err(de::Error::custom("invalid project favicon path"));
                }
                Ok(Self::ProjectFavicon { cwd, path })
            }
            Raw::NativeAppIcon { app } => Ok(Self::NativeAppIcon { app }),
            Raw::EnvironmentThemeBackground { theme_id } => {
                if !is_valid_environment_theme_id(&theme_id) {
                    return Err(de::Error::custom("invalid environment themeId"));
                }
                Ok(Self::EnvironmentThemeBackground { theme_id })
            }
            Raw::SourceControlMedia {
                cwd,
                url,
                repository,
            } => {
                if js_utf16_len(cwd.as_str()) > ASSET_PATH_MAX_LENGTH
                    || js_utf16_len(url.as_str()) > 2048
                {
                    return Err(de::Error::custom("github-media cwd/url exceeds max length"));
                }
                if let Some(r) = &repository
                    && js_utf16_len(r.as_str()) > 512
                {
                    return Err(de::Error::custom("github-media repository exceeds 512 chars"));
                }
                Ok(Self::SourceControlMedia {
                    cwd,
                    url,
                    repository,
                })
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetCreateUrlInput {
    pub resource: AssetResource,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetImageDimensions {
    pub width: PositiveInt,
    pub height: PositiveInt,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetCreateUrlResult {
    pub relative_url: TrimmedNonEmptyString,
    pub expires_at: serde_json::Number,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_dimensions: Option<AssetImageDimensions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_revision: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_app_document_proof: Option<TrimmedNonEmptyString>,
}

impl<'de> Deserialize<'de> for AssetCreateUrlResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            relative_url: TrimmedNonEmptyString,
            expires_at: serde_json::Number,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            source_path: Option<TrimmedNonEmptyString>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            image_dimensions: Option<AssetImageDimensions>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            file_revision: Option<TrimmedNonEmptyString>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            mcp_app_document_proof: Option<TrimmedNonEmptyString>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !is_valid_asset_relative_url(raw.relative_url.as_str()) {
            return Err(de::Error::custom(
                "asset relativeUrl must match /api/assets/<segment>/<file> without traversal",
            ));
        }
        if let Some(sp) = &raw.source_path
            && js_utf16_len(sp.as_str()) > ASSET_PATH_MAX_LENGTH
        {
            return Err(de::Error::custom("asset sourcePath exceeds 1024 chars"));
        }
        if let Some(rev) = &raw.file_revision
            && js_utf16_len(rev.as_str()) > 256
        {
            return Err(de::Error::custom("asset fileRevision exceeds 256 chars"));
        }
        Ok(Self {
            relative_url: raw.relative_url,
            expires_at: raw.expires_at,
            source_path: raw.source_path,
            image_dimensions: raw.image_dimensions,
            file_revision: raw.file_revision,
            mcp_app_document_proof: raw.mcp_app_document_proof,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentCreateUploadUrlResult {
    pub attachment_id: TrimmedNonEmptyString,
    pub relative_url: TrimmedNonEmptyString,
    pub expires_at: serde_json::Number,
}

impl<'de> Deserialize<'de> for AttachmentCreateUploadUrlResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            attachment_id: TrimmedNonEmptyString,
            relative_url: TrimmedNonEmptyString,
            expires_at: serde_json::Number,
        }
        let raw = Raw::deserialize(deserializer)?;
        if js_utf16_len(raw.attachment_id.as_str()) > 256 {
            return Err(de::Error::custom("attachmentId exceeds 256 chars"));
        }
        if !is_valid_attachment_upload_relative_url(raw.relative_url.as_str()) {
            return Err(de::Error::custom(
                "attachment upload relativeUrl must match /api/attachments/upload/<token>",
            ));
        }
        Ok(Self {
            attachment_id: raw.attachment_id,
            relative_url: raw.relative_url,
            expires_at: raw.expires_at,
        })
    }
}

/// Terminal column count in `1..=1000`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct TerminalCols(u16);

impl TerminalCols {
    pub fn new(cols: u16) -> Result<Self, &'static str> {
        if (1..=TERMINAL_MAX_COLS).contains(&cols) {
            Ok(Self(cols))
        } else {
            Err("terminal cols must be between 1 and 1000")
        }
    }

    pub fn get(self) -> u16 {
        self.0
    }
}

impl<'de> Deserialize<'de> for TerminalCols {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u16::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

/// Terminal row count in `1..=500`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct TerminalRows(u16);

impl TerminalRows {
    pub fn new(rows: u16) -> Result<Self, &'static str> {
        if (1..=TERMINAL_MAX_ROWS).contains(&rows) {
            Ok(Self(rows))
        } else {
            Err("terminal rows must be between 1 and 500")
        }
    }

    pub fn get(self) -> u16 {
        self.0
    }
}

impl<'de> Deserialize<'de> for TerminalRows {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u16::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

/// Client-chosen terminal identifier (trimmed non-empty, max 128 chars).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct TerminalId(String);

impl TerminalId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if js_utf16_len(&trimmed) > 128 {
            return Err("terminalId must be at most 128 characters");
        }
        Ok(Self(trimmed))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for TerminalId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Validated terminal environment map (max 128 entries, valid keys, value <= 8192 chars).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct TerminalEnv(pub BTreeMap<String, String>);

impl<'de> Deserialize<'de> for TerminalEnv {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let map = BTreeMap::<String, String>::deserialize(deserializer)?;
        if map.len() > 128 {
            return Err(de::Error::custom(
                "terminal env must contain at most 128 variables",
            ));
        }
        for (k, v) in &map {
            if !is_valid_env_var_name(k) {
                return Err(de::Error::custom("invalid terminal env variable name"));
            }
            if js_utf16_len(v) > 8_192 {
                return Err(de::Error::custom(
                    "terminal env variable value exceeds 8192 characters",
                ));
            }
        }
        Ok(Self(map))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalSessionStatus {
    Starting,
    Running,
    Exited,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalWritePhase {
    Start,
    Continue,
    End,
    Abort,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenInput {
    pub thread_id: TrimmedNonEmptyString,
    pub terminal_id: TerminalId,
    pub cwd: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub worktree_path: OptionalNullable<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub cols: Option<TerminalCols>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub rows: Option<TerminalRows>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub env: Option<TerminalEnv>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider_instance_id: Option<ProviderInstanceId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub stop_on_settle: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRestartInput {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub terminal_id: Option<TerminalId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub expected_pid: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub cols: Option<TerminalCols>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub rows: Option<TerminalRows>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalObserveInput {
    pub thread_id: TrimmedNonEmptyString,
    pub terminal_id: TerminalId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub supports_snapshot_sequence_state: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAttachInput {
    pub thread_id: TrimmedNonEmptyString,
    pub terminal_id: TerminalId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub supports_snapshot_sequence_state: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub cwd: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub worktree_path: OptionalNullable<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub cols: Option<TerminalCols>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub rows: Option<TerminalRows>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub env: Option<TerminalEnv>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider_instance_id: Option<ProviderInstanceId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub stop_on_settle: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub restart_if_not_running: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub resume: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub max_history_bytes: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWriteInput {
    pub thread_id: TrimmedNonEmptyString,
    pub terminal_id: TerminalId,
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bracketed_paste: Option<TerminalWritePhase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_write: Option<TerminalWritePhase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_pid: Option<PositiveInt>,
}

impl<'de> Deserialize<'de> for TerminalWriteInput {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            thread_id: TrimmedNonEmptyString,
            terminal_id: TerminalId,
            data: String,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            bracketed_paste: Option<TerminalWritePhase>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            plain_write: Option<TerminalWritePhase>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            binary: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            reply: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            expected_pid: Option<PositiveInt>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.data.encode_utf16().count() > TERMINAL_WRITE_MAX_LENGTH {
            return Err(de::Error::custom(
                "terminal write data exceeds 65536 UTF-16 code units",
            ));
        }
        let is_abort = raw.plain_write == Some(TerminalWritePhase::Abort);
        if is_abort != raw.data.is_empty() {
            return Err(de::Error::custom(
                "TerminalWriteInput data must be empty iff plainWrite is 'abort'",
            ));
        }
        Ok(Self {
            thread_id: raw.thread_id,
            terminal_id: raw.terminal_id,
            data: raw.data,
            bracketed_paste: raw.bracketed_paste,
            plain_write: raw.plain_write,
            binary: raw.binary,
            reply: raw.reply,
            expected_pid: raw.expected_pid,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResizeInput {
    pub thread_id: TrimmedNonEmptyString,
    pub terminal_id: TerminalId,
    pub cols: TerminalCols,
    pub rows: TerminalRows,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalClearInput {
    pub thread_id: TrimmedNonEmptyString,
    pub terminal_id: TerminalId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCloseInput {
    pub thread_id: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub terminal_id: Option<TerminalId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub delete_history: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WorkspaceEnvironmentStatusKind {
    #[serde(rename = "absent")]
    Absent,
    #[serde(rename = "not-allowed")]
    NotAllowed,
    #[serde(rename = "denied")]
    Denied,
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "error")]
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WorkspaceEnvironmentSource {
    #[serde(rename = "approved-local")]
    ApprovedLocal,
    #[serde(rename = "borrowed-provider")]
    BorrowedProvider,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWorkspaceEnvironmentState {
    pub status: WorkspaceEnvironmentStatusKind,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub source: Option<WorkspaceEnvironmentSource>,
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub hook_free_borrowed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub applied_generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub current_generation: Option<String>,
    pub stale: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionSnapshot {
    pub thread_id: String,
    pub terminal_id: String,
    pub cwd: String,
    pub worktree_path: Option<TrimmedNonEmptyString>,
    pub status: TerminalSessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_environment: Option<TerminalWorkspaceEnvironmentState>,
    pub pid: Option<PositiveInt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_conditional_writes: Option<bool>,
    pub history: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_sequence_state: Option<u32>,
    pub exit_code: Option<i64>,
    pub exit_signal: Option<i64>,
    pub label: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cols: Option<TerminalCols>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<TerminalRows>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl<'de> Deserialize<'de> for TerminalSessionSnapshot {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            thread_id: String,
            terminal_id: String,
            cwd: String,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            worktree_path: Option<TrimmedNonEmptyString>,
            status: TerminalSessionStatus,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            workspace_environment: Option<TerminalWorkspaceEnvironmentState>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            pid: Option<PositiveInt>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            supports_conditional_writes: Option<bool>,
            history: String,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            history_sequence_state: Option<u32>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            exit_code: Option<i64>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            exit_signal: Option<i64>,
            label: String,
            updated_at: String,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            sequence: Option<u64>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            cols: Option<TerminalCols>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            rows: Option<TerminalRows>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            error: Option<String>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.thread_id.is_empty() || raw.terminal_id.is_empty() || raw.cwd.is_empty() {
            return Err(de::Error::custom(
                "TerminalSessionSnapshot threadId, terminalId, and cwd must be non-empty",
            ));
        }
        if js_utf16_len(&raw.label) > 128 {
            return Err(de::Error::custom(
                "TerminalSessionSnapshot label must be at most 128 chars",
            ));
        }
        if let Some(state) = raw.history_sequence_state
            && !(1..=TERMINAL_HISTORY_SEQUENCE_STATE_MAX).contains(&state)
        {
            return Err(de::Error::custom(
                "TerminalSessionSnapshot historySequenceState out of range",
            ));
        }
        if let Some(err) = &raw.error
            && err.is_empty()
        {
            return Err(de::Error::custom(
                "TerminalSessionSnapshot error must be non-empty when present",
            ));
        }
        Ok(Self {
            thread_id: raw.thread_id,
            terminal_id: raw.terminal_id,
            cwd: raw.cwd,
            worktree_path: raw.worktree_path,
            status: raw.status,
            workspace_environment: raw.workspace_environment,
            pid: raw.pid,
            supports_conditional_writes: raw.supports_conditional_writes,
            history: raw.history,
            history_sequence_state: raw.history_sequence_state,
            exit_code: raw.exit_code,
            exit_signal: raw.exit_signal,
            label: raw.label,
            updated_at: raw.updated_at,
            sequence: raw.sequence,
            cols: raw.cols,
            rows: raw.rows,
            error: raw.error,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSummary {
    pub thread_id: String,
    pub terminal_id: String,
    pub cwd: String,
    pub worktree_path: Option<TrimmedNonEmptyString>,
    pub status: TerminalSessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_environment: Option<TerminalWorkspaceEnvironmentState>,
    pub pid: Option<PositiveInt>,
    pub exit_code: Option<i64>,
    pub exit_signal: Option<i64>,
    pub has_running_subprocess: bool,
    pub label: String,
    pub updated_at: String,
}

impl<'de> Deserialize<'de> for TerminalSummary {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            thread_id: String,
            terminal_id: String,
            cwd: String,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            worktree_path: Option<TrimmedNonEmptyString>,
            status: TerminalSessionStatus,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            workspace_environment: Option<TerminalWorkspaceEnvironmentState>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            pid: Option<PositiveInt>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            exit_code: Option<i64>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            exit_signal: Option<i64>,
            has_running_subprocess: bool,
            label: String,
            updated_at: String,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.thread_id.is_empty() || raw.terminal_id.is_empty() || raw.cwd.is_empty() {
            return Err(de::Error::custom(
                "TerminalSummary threadId, terminalId, and cwd must be non-empty",
            ));
        }
        if js_utf16_len(&raw.label) > 128 {
            return Err(de::Error::custom(
                "TerminalSummary label must be at most 128 chars",
            ));
        }
        Ok(Self {
            thread_id: raw.thread_id,
            terminal_id: raw.terminal_id,
            cwd: raw.cwd,
            worktree_path: raw.worktree_path,
            status: raw.status,
            workspace_environment: raw.workspace_environment,
            pid: raw.pid,
            exit_code: raw.exit_code,
            exit_signal: raw.exit_signal,
            has_running_subprocess: raw.has_running_subprocess,
            label: raw.label,
            updated_at: raw.updated_at,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum TerminalMetadataStreamEvent {
    #[serde(rename = "snapshot", rename_all = "camelCase")]
    Snapshot {
        terminals: Vec<TerminalSummary>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        manager_id: Option<String>,
    },
    #[serde(rename = "upsert")]
    Upsert { terminal: Box<TerminalSummary> },
    #[serde(rename = "remove", rename_all = "camelCase")]
    Remove {
        thread_id: String,
        terminal_id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum TerminalAttachStreamEvent {
    #[serde(rename = "snapshot")]
    Snapshot { snapshot: TerminalSessionSnapshot },
    #[serde(rename = "output", rename_all = "camelCase")]
    Output {
        thread_id: String,
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        sequence: Option<u64>,
        data: String,
    },
    #[serde(rename = "exited", rename_all = "camelCase")]
    Exited {
        thread_id: String,
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        sequence: Option<u64>,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        exit_code: Option<i64>,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        exit_signal: Option<i64>,
    },
    #[serde(rename = "closed", rename_all = "camelCase")]
    Closed {
        thread_id: String,
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        sequence: Option<u64>,
    },
    #[serde(rename = "error", rename_all = "camelCase")]
    Error {
        thread_id: String,
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        sequence: Option<u64>,
        message: String,
    },
    #[serde(rename = "cleared", rename_all = "camelCase")]
    Cleared {
        thread_id: String,
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        sequence: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        pending_control_sequence: Option<String>,
    },
    #[serde(rename = "restarted", rename_all = "camelCase")]
    Restarted {
        thread_id: String,
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        sequence: Option<u64>,
        snapshot: TerminalSessionSnapshot,
    },
    #[serde(rename = "activity", rename_all = "camelCase")]
    Activity {
        thread_id: String,
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        sequence: Option<u64>,
        has_running_subprocess: bool,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        cols: Option<TerminalCols>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        rows: Option<TerminalRows>,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeServerConfigInput {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub omit_keybindings: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub environment_themes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub usage_limit_sources: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub host_pressure: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub usage_limits_command: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub workspace_snapshots_on_demand: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider_catalogs_on_demand: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider_catalog_digests: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider_status_deltas: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub model_capability_profiles: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OtlpEndpointSource {
    Environment,
    Bootstrap,
    Settings,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub environment: ExecutionEnvironmentDescriptor,
    pub auth: ServerAuthDescriptor,
    pub cwd: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub hostname: Option<String>,
    pub keybindings_config_path: TrimmedNonEmptyString,
    pub keybindings: Vec<serde_json::Value>,
    pub issues: Vec<serde_json::Value>,
    pub providers: Vec<serde_json::Value>,
    pub available_editors: Vec<serde_json::Value>,
    pub observability: serde_json::Value,
    pub settings: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub managed_policy: Option<ManagedPolicySummary>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub execution_plans_v1: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub execution_runs_v1: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub server_time: Option<IsoDateTime>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type")]
pub enum ServerConfigStreamEvent {
    #[serde(rename = "snapshot")]
    Snapshot { version: u32, config: ServerConfig },
    #[serde(rename = "compactSnapshot")]
    CompactSnapshot { version: u32, config: ServerConfig },
    #[serde(rename = "keybindingsUpdated")]
    KeybindingsUpdated {
        version: u32,
        payload: serde_json::Value,
    },
    #[serde(rename = "providerStatuses")]
    ProviderStatuses {
        version: u32,
        payload: serde_json::Value,
    },
    #[serde(rename = "providerStatusDeltas")]
    ProviderStatusDeltas {
        version: u32,
        payload: serde_json::Value,
    },
    #[serde(rename = "settingsUpdated")]
    SettingsUpdated {
        version: u32,
        payload: serde_json::Value,
    },
    #[serde(rename = "environmentThemesUpdated")]
    EnvironmentThemesUpdated {
        version: u32,
        payload: serde_json::Value,
    },
    #[serde(rename = "usageLimitSourcesUpdated")]
    UsageLimitSourcesUpdated {
        version: u32,
        payload: serde_json::Value,
    },
    #[serde(rename = "hostPressureUpdated")]
    HostPressureUpdated {
        version: u32,
        payload: serde_json::Value,
    },
}

impl<'de> Deserialize<'de> for ServerConfigStreamEvent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "type")]
        enum Raw {
            #[serde(rename = "snapshot")]
            Snapshot { version: u32, config: ServerConfig },
            #[serde(rename = "compactSnapshot")]
            CompactSnapshot { version: u32, config: ServerConfig },
            #[serde(rename = "keybindingsUpdated")]
            KeybindingsUpdated {
                version: u32,
                payload: serde_json::Value,
            },
            #[serde(rename = "providerStatuses")]
            ProviderStatuses {
                version: u32,
                payload: serde_json::Value,
            },
            #[serde(rename = "providerStatusDeltas")]
            ProviderStatusDeltas {
                version: u32,
                payload: serde_json::Value,
            },
            #[serde(rename = "settingsUpdated")]
            SettingsUpdated {
                version: u32,
                payload: serde_json::Value,
            },
            #[serde(rename = "environmentThemesUpdated")]
            EnvironmentThemesUpdated {
                version: u32,
                payload: serde_json::Value,
            },
            #[serde(rename = "usageLimitSourcesUpdated")]
            UsageLimitSourcesUpdated {
                version: u32,
                payload: serde_json::Value,
            },
            #[serde(rename = "hostPressureUpdated")]
            HostPressureUpdated {
                version: u32,
                payload: serde_json::Value,
            },
        }
        let raw = Raw::deserialize(deserializer)?;
        let version = match &raw {
            Raw::Snapshot { version, .. }
            | Raw::CompactSnapshot { version, .. }
            | Raw::KeybindingsUpdated { version, .. }
            | Raw::ProviderStatuses { version, .. }
            | Raw::ProviderStatusDeltas { version, .. }
            | Raw::SettingsUpdated { version, .. }
            | Raw::EnvironmentThemesUpdated { version, .. }
            | Raw::UsageLimitSourcesUpdated { version, .. }
            | Raw::HostPressureUpdated { version, .. } => *version,
        };
        if version != 1 {
            return Err(de::Error::custom(
                "ServerConfigStreamEvent requires version = 1",
            ));
        }
        Ok(match raw {
            Raw::Snapshot { version, config } => Self::Snapshot { version, config },
            Raw::CompactSnapshot { version, config } => Self::CompactSnapshot { version, config },
            Raw::KeybindingsUpdated { version, payload } => {
                Self::KeybindingsUpdated { version, payload }
            }
            Raw::ProviderStatuses { version, payload } => {
                Self::ProviderStatuses { version, payload }
            }
            Raw::ProviderStatusDeltas { version, payload } => {
                Self::ProviderStatusDeltas { version, payload }
            }
            Raw::SettingsUpdated { version, payload } => Self::SettingsUpdated { version, payload },
            Raw::EnvironmentThemesUpdated { version, payload } => {
                Self::EnvironmentThemesUpdated { version, payload }
            }
            Raw::UsageLimitSourcesUpdated { version, payload } => {
                Self::UsageLimitSourcesUpdated { version, payload }
            }
            Raw::HostPressureUpdated { version, payload } => {
                Self::HostPressureUpdated { version, payload }
            }
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ServerSelfUpdateOutcomeStatus {
    #[serde(rename = "committed")]
    Committed,
    #[serde(rename = "rolled-back")]
    RolledBack,
    #[serde(rename = "failed")]
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSelfUpdateOutcome {
    pub id: TrimmedNonEmptyString,
    pub from_version: TrimmedNonEmptyString,
    pub target_version: TrimmedNonEmptyString,
    pub status: ServerSelfUpdateOutcomeStatus,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub reason: Option<TrimmedNonEmptyString>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerLifecycleReadyPayload {
    pub at: IsoDateTime,
    pub environment: ExecutionEnvironmentDescriptor,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub update_outcome: Option<ServerSelfUpdateOutcome>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerBootstrapStatus {
    Pending,
    Complete,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerLifecycleWelcomePayload {
    pub environment: ExecutionEnvironmentDescriptor,
    pub cwd: TrimmedNonEmptyString,
    pub project_name: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_status: Option<ServerBootstrapStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_project_created: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bootstrap_thread_created: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LegacyThreadMigrationStatus {
    Running,
    Complete,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerLifecycleLegacyThreadMigrationPayload {
    pub status: LegacyThreadMigrationStatus,
    pub total_thread_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type")]
pub enum ServerLifecycleStreamEvent {
    #[serde(rename = "welcome")]
    Welcome {
        version: u32,
        sequence: u64,
        payload: ServerLifecycleWelcomePayload,
    },
    #[serde(rename = "ready")]
    Ready {
        version: u32,
        sequence: u64,
        payload: ServerLifecycleReadyPayload,
    },
    #[serde(rename = "legacyThreadMigration")]
    LegacyThreadMigration {
        version: u32,
        sequence: u64,
        payload: ServerLifecycleLegacyThreadMigrationPayload,
    },
}

impl<'de> Deserialize<'de> for ServerLifecycleStreamEvent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "type")]
        enum Raw {
            #[serde(rename = "welcome")]
            Welcome {
                version: u32,
                sequence: u64,
                payload: ServerLifecycleWelcomePayload,
            },
            #[serde(rename = "ready")]
            Ready {
                version: u32,
                sequence: u64,
                payload: ServerLifecycleReadyPayload,
            },
            #[serde(rename = "legacyThreadMigration")]
            LegacyThreadMigration {
                version: u32,
                sequence: u64,
                payload: ServerLifecycleLegacyThreadMigrationPayload,
            },
        }
        let raw = Raw::deserialize(deserializer)?;
        let version = match &raw {
            Raw::Welcome { version, .. }
            | Raw::Ready { version, .. }
            | Raw::LegacyThreadMigration { version, .. } => *version,
        };
        if version != 1 {
            return Err(de::Error::custom(
                "ServerLifecycleStreamEvent requires version = 1",
            ));
        }
        Ok(match raw {
            Raw::Welcome {
                version,
                sequence,
                payload,
            } => Self::Welcome {
                version,
                sequence,
                payload,
            },
            Raw::Ready {
                version,
                sequence,
                payload,
            } => Self::Ready {
                version,
                sequence,
                payload,
            },
            Raw::LegacyThreadMigration {
                version,
                sequence,
                payload,
            } => Self::LegacyThreadMigration {
                version,
                sequence,
                payload,
            },
        })
    }
}
