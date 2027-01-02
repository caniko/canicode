use canicode_protocol::environment::ScopedThreadRef;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SidebarThreadStatus {
    Ready,
    Preparing,
    Working,
    Waiting,
    Failed,
    Limited,
    Request,
    Approval,
    Input,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingSubagentRequestKind {
    Approval,
    UserInput,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadRuntimeStatus {
    Preparing,
    Queued,
    Starting,
    Running,
    Waiting,
    Idle,
    Failed,
    Stopped,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRuntimeSummary {
    pub status: ThreadRuntimeStatus,
    pub last_error_class: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarStatusInput {
    pub has_pending_approvals: bool,
    pub has_pending_user_input: bool,
    pub pending_subagent_request: Option<PendingSubagentRequestKind>,
    pub pending_guest_message_count: u64,
    pub runtime: Option<ThreadRuntimeSummary>,
    pub blocked_on_thread_wait: bool,
}

/// Pure sidebar thread status derivation verified against `sidebar-status-oracle.json`.
pub fn derive_sidebar_thread_status(input: &SidebarStatusInput) -> SidebarThreadStatus {
    if input.has_pending_approvals
        || input.pending_subagent_request == Some(PendingSubagentRequestKind::Approval)
    {
        return SidebarThreadStatus::Approval;
    }
    if input.has_pending_user_input
        || input.pending_subagent_request == Some(PendingSubagentRequestKind::UserInput)
    {
        return SidebarThreadStatus::Input;
    }
    if input.pending_guest_message_count > 0 {
        return SidebarThreadStatus::Request;
    }
    let Some(runtime) = &input.runtime else {
        return SidebarThreadStatus::Ready;
    };
    match runtime.status {
        ThreadRuntimeStatus::Preparing => SidebarThreadStatus::Preparing,
        ThreadRuntimeStatus::Queued
        | ThreadRuntimeStatus::Starting
        | ThreadRuntimeStatus::Waiting => SidebarThreadStatus::Working,
        ThreadRuntimeStatus::Running => {
            if input.blocked_on_thread_wait {
                SidebarThreadStatus::Waiting
            } else {
                SidebarThreadStatus::Working
            }
        }
        ThreadRuntimeStatus::Idle => SidebarThreadStatus::Waiting,
        ThreadRuntimeStatus::Failed => {
            if runtime.last_error_class.as_deref() == Some("usage_limit") {
                SidebarThreadStatus::Limited
            } else {
                SidebarThreadStatus::Failed
            }
        }
        ThreadRuntimeStatus::Stopped => SidebarThreadStatus::Ready,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarRowModel {
    pub thread_ref: ScopedThreadRef,
    pub title: String,
    pub project_label: String,
    pub branch: Option<String>,
    pub status: SidebarThreadStatus,
    pub unread: bool,
    pub pinned: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TimelineRole {
    User,
    Assistant,
    System,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightToken {
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TimelineBlock {
    MarkdownText {
        text: String,
    },
    CodeBlock {
        language: String,
        source: String,
        tokens: Vec<HighlightToken>,
    },
    MathBlock {
        latex: String,
        display_mode: bool,
        rendered_text: String,
    },
    DiagramBlock {
        format: String,
        source: String,
        title: String,
        nodes: Vec<String>,
        edges: Vec<(usize, usize, String)>,
    },
    TerminalBlock {
        terminal_id: String,
        title: String,
        cols: u16,
        rows: u16,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineRowModel {
    pub id: String,
    pub role: TimelineRole,
    pub author_label: String,
    pub timestamp_label: String,
    pub blocks: Vec<TimelineBlock>,
}

impl TimelineRowModel {
    /// Extracts searchable plain text across all blocks in this timeline row.
    pub fn searchable_text(&self) -> String {
        let mut parts = vec![self.author_label.as_str()];
        for block in &self.blocks {
            match block {
                TimelineBlock::MarkdownText { text } => parts.push(text.as_str()),
                TimelineBlock::CodeBlock { source, .. } => parts.push(source.as_str()),
                TimelineBlock::MathBlock {
                    latex,
                    rendered_text,
                    ..
                } => {
                    parts.push(latex.as_str());
                    parts.push(rendered_text.as_str());
                }
                TimelineBlock::DiagramBlock { title, source, .. } => {
                    parts.push(title.as_str());
                    parts.push(source.as_str());
                }
                TimelineBlock::TerminalBlock { title, .. } => parts.push(title.as_str()),
            }
        }
        parts.join("\n")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub row_id: String,
    pub byte_start: usize,
    pub byte_end: usize,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct StatusOracle {
        statuses: Vec<StatusCase>,
    }

    #[derive(Deserialize)]
    struct StatusCase {
        input: SidebarStatusInput,
        expected: SidebarThreadStatus,
    }

    #[test]
    fn sidebar_status_matches_all_oracle_cases() {
        let raw = include_str!("../../canicode-gpui/tests/fixtures/sidebar-status-oracle.json");
        let oracle: StatusOracle = serde_json::from_str(raw).expect("parse sidebar oracle");
        assert_eq!(oracle.statuses.len(), 19);
        for case in oracle.statuses {
            assert_eq!(derive_sidebar_thread_status(&case.input), case.expected);
        }
    }
}
