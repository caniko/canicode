//! Autopilot controls, `Ctrl+Shift+N` new-local shortcut, `/loop N` coordinator,
//! batch notification settings, ticketed `/api/assets/<ticket>/<file>` preview & external open,
//! pending Operator Requests (OPs), and Git/PR/File/Terminal workspace panel descriptors.

use canicode_protocol::primitives::{EnvironmentId, ProjectId, ThreadId};
use canicode_protocol::rpc::is_valid_asset_relative_url;
use serde::{Deserialize, Serialize};

use crate::canicode_ext::i18n::{
    Locale, MessageKey, format_loop_banner, format_loop_control_label, translate,
};
use crate::canicode_ext::tools_settings::sanitize_safe_ui_text;
use crate::platform::{HostBridge, HostBridgeError, validate_external_url};

/// Keybinding descriptor for `Ctrl+Shift+N` (`chat.newLocal` outside terminal focus).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyShortcut {
    pub ctrl_or_cmd: bool,
    pub shift: bool,
    pub alt: bool,
    pub key: String,
    pub when: String,
}

pub fn ctrl_shift_n_new_local() -> KeyShortcut {
    KeyShortcut {
        ctrl_or_cmd: true,
        shift: true,
        alt: false,
        key: "N".to_string(),
        when: "!terminalFocus".to_string(),
    }
}

/// Returns true if the pressed key chord matches `Ctrl+Shift+N` when terminal is unfocused.
pub fn matches_ctrl_shift_n(ctrl_or_cmd: bool, shift: bool, alt: bool, key: &str, terminal_focus: bool) -> bool {
    ctrl_or_cmd && shift && !alt && !terminal_focus && key.eq_ignore_ascii_case("n")
}

/// Autopilot settings tab model including batch notification toggle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotSettingsModel {
    pub enabled: bool,
    pub default_concurrency: u8,
    pub default_duration_minutes: Option<u32>,
    pub batch_notifications_enabled: bool,
    pub system_prompt_override: Option<String>,
    pub orchestrator_model: Option<String>,
    pub suborchestrator_model: Option<String>,
}

impl Default for AutopilotSettingsModel {
    fn default() -> Self {
        Self {
            enabled: true,
            default_concurrency: 2,
            default_duration_minutes: Some(360),
            batch_notifications_enabled: false,
            system_prompt_override: None,
            orchestrator_model: None,
            suborchestrator_model: None,
        }
    }
}

impl AutopilotSettingsModel {
    pub fn set_concurrency(&mut self, slots: u8) -> Result<(), &'static str> {
        if (1..=4).contains(&slots) {
            self.default_concurrency = slots;
            Ok(())
        } else {
            Err("Autopilot concurrency must be between 1 and 4")
        }
    }

    pub fn toggle_batch_notifications(&mut self) -> bool {
        self.batch_notifications_enabled = !self.batch_notifications_enabled;
        self.batch_notifications_enabled
    }

    pub fn reset_system_prompt(&mut self) {
        self.system_prompt_override = None;
    }
}

/// Parsed `/loop` or `/loop N` slash command.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LoopSlashCommand {
    Toggle,
    Runs { runs: u32 },
}

/// Parses `/loop` (toggle), `/loop N` (1..=999 runs), or `/loop 0` (turn off).
pub fn parse_loop_slash_command(text: &str) -> Option<LoopSlashCommand> {
    let trimmed = text.trim();
    let rest = trimmed
        .strip_prefix("/loop")
        .or_else(|| trimmed.strip_prefix("/LOOP"))
        .or_else(|| {
            if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("/loop") {
                Some(&trimmed[5..])
            } else {
                None
            }
        })?;
    if rest.is_empty() {
        return Some(LoopSlashCommand::Toggle);
    }
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let digits = rest.trim();
    if digits.is_empty() {
        return Some(LoopSlashCommand::Toggle);
    }
    if digits.len() <= 3 && digits.bytes().all(|b| b.is_ascii_digit()) {
        let runs: u32 = digits.parse().ok()?;
        return Some(LoopSlashCommand::Runs { runs });
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopRunStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
    Cancelled,
    RolledBack,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopDecision {
    Wait,
    Resend,
    Finish,
    Disarm,
}

/// Per-thread `/loop N` state machine matching `apps/web/src/components/chat/loopMode.logic.ts`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopModeState {
    pub armed: bool,
    pub prompt: Option<String>,
    /// Remaining runs to start after the active run; `None` repeats indefinitely until stopped.
    pub remaining: Option<u32>,
    pub iteration: u32,
    pub last_handled_run_id: Option<String>,
}

impl LoopModeState {
    pub fn apply_slash_command(&mut self, cmd: LoopSlashCommand) {
        match cmd {
            LoopSlashCommand::Toggle => {
                if self.armed {
                    self.disarm();
                } else {
                    self.armed = true;
                    self.remaining = None;
                    self.iteration = self.iteration.max(1);
                }
            }
            LoopSlashCommand::Runs { runs: 0 } => self.disarm(),
            LoopSlashCommand::Runs { runs } => {
                self.armed = true;
                self.remaining = Some(runs.saturating_sub(1));
                self.iteration = 1;
            }
        }
    }

    pub fn arm_with_prompt(&mut self, prompt: String, runs: Option<u32>) {
        self.armed = true;
        self.prompt = Some(prompt);
        self.iteration = 1;
        self.remaining = runs.map(|n| n.saturating_sub(1));
    }

    pub fn disarm(&mut self) {
        self.armed = false;
        self.prompt = None;
        self.remaining = None;
    }

    pub fn decide_next(
        &self,
        latest_run_id: Option<&str>,
        latest_run_status: Option<LoopRunStatus>,
        has_pending_request: bool,
        latest_run_is_autopilot: bool,
    ) -> LoopDecision {
        if !self.armed || self.prompt.is_none() {
            return LoopDecision::Wait;
        }
        let (Some(run_id), Some(status)) = (latest_run_id, latest_run_status) else {
            return LoopDecision::Wait;
        };
        if self.last_handled_run_id.as_deref() == Some(run_id) {
            return LoopDecision::Wait;
        }
        if latest_run_is_autopilot {
            return LoopDecision::Disarm;
        }
        if matches!(
            status,
            LoopRunStatus::Failed
                | LoopRunStatus::Interrupted
                | LoopRunStatus::Cancelled
                | LoopRunStatus::RolledBack
        ) {
            return LoopDecision::Disarm;
        }
        if status != LoopRunStatus::Completed || has_pending_request {
            return LoopDecision::Wait;
        }
        if self.remaining == Some(0) {
            LoopDecision::Finish
        } else {
            LoopDecision::Resend
        }
    }

    pub fn banner(&self, locale: Locale, autopilot_managed: bool) -> Option<LoopBannerView> {
        if autopilot_managed {
            return Some(LoopBannerView {
                active: false,
                title: translate(locale, MessageKey::LoopUnavailableAutopilot).to_string(),
                control_label: translate(locale, MessageKey::LoopStoppedLabel).to_string(),
                iteration: self.iteration,
                remaining: self.remaining,
            });
        }
        if !self.armed {
            return None;
        }
        let iteration = self.iteration.max(1);
        Some(LoopBannerView {
            active: true,
            title: format_loop_banner(locale, iteration, self.remaining),
            control_label: format_loop_control_label(locale, iteration, self.remaining),
            iteration,
            remaining: self.remaining,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopBannerView {
    pub active: bool,
    pub title: String,
    pub control_label: String,
    pub iteration: u32,
    pub remaining: Option<u32>,
}

/// Validated ticketed `/api/assets/<ticket>/<file>` target for preview images and external open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketedAssetPreview {
    pub relative_url: String,
    pub file_name: String,
    pub is_image: bool,
    pub expires_at_ms: u64,
}

impl TicketedAssetPreview {
    /// Validates strictly against `/api/assets/<ticket>/<file>` with zero traversal.
    pub fn new(relative_url: impl Into<String>, expires_at_ms: u64) -> Result<Self, &'static str> {
        let relative_url = relative_url.into();
        if !is_valid_asset_relative_url(&relative_url) {
            return Err("invalid ticketed asset relative URL");
        }
        let file_name = relative_url
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_string();
        let lower = file_name.to_ascii_lowercase();
        let is_image = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"]
            .iter()
            .any(|ext| lower.ends_with(ext));
        Ok(Self {
            relative_url,
            file_name,
            is_image,
            expires_at_ms,
        })
    }

    pub fn is_expired(&self, now_ms: u64) -> bool {
        now_ms >= self.expires_at_ms
    }

    /// Resolves a safe external URL against `origin` (`http://` or `https://`).
    pub fn resolve_external_url(&self, origin: &str) -> Result<String, HostBridgeError> {
        let trimmed = origin.trim().trim_end_matches('/');
        if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
            return Err(HostBridgeError::InvalidUrl {
                url: trimmed.to_string(),
                reason: "asset preview origin must use http or https".to_string(),
            });
        }
        let full = format!("{trimmed}{}", self.relative_url);
        validate_external_url(&full)?;
        Ok(full)
    }

    /// Opens the ticketed asset externally through the one-way [`HostBridge`] boundary.
    pub async fn open_external(
        &self,
        origin: &str,
        bridge: &dyn HostBridge,
    ) -> Result<(), HostBridgeError> {
        let url = self.resolve_external_url(origin)?;
        bridge.open_external_url(&url).await
    }
}

/// Operator Request (OP) kind matching `apps/web/src/components/chat/OperatorRequestCard.tsx`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OperatorRequestKind {
    Vagrant,
    Agenix,
    Ops,
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OperatorRequestPrivilege {
    User,
    Fido2User,
    ElevatedExternal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperatorRequestStatus {
    Pending,
    Active,
    Submitted,
    Declined,
    Cancelled,
    Expired,
}

impl OperatorRequestStatus {
    pub const fn is_pending(self) -> bool {
        matches!(self, Self::Pending | Self::Active)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorRequestView {
    pub id: String,
    pub environment_id: EnvironmentId,
    pub thread_id: Option<ThreadId>,
    pub kind: OperatorRequestKind,
    pub privilege: OperatorRequestPrivilege,
    pub status: OperatorRequestStatus,
    pub summary: String,
    pub can_answer: bool,
    pub can_cancel: bool,
    pub can_launch_desktop: bool,
    pub preview_asset: Option<TicketedAssetPreview>,
}

impl OperatorRequestView {
    pub fn sanitized(mut self) -> Self {
        self.summary = sanitize_safe_ui_text(&self.summary);
        self
    }
}

/// Git / PR / File / Terminal side panel descriptors attached to an active thread/project.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPanelSummary {
    pub branch: Option<String>,
    pub dirty_files: usize,
    pub ahead: u32,
    pub behind: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestPanelSummary {
    pub number: u64,
    pub title: String,
    pub state: String,
    pub checks_passed: usize,
    pub checks_total: usize,
    pub external_url: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePanelSummary {
    pub project_id: Option<ProjectId>,
    pub selected_relative_path: Option<String>,
    pub ticketed_preview: Option<TicketedAssetPreview>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalPanelSummary {
    pub attached_terminal_id: Option<String>,
    pub focused: bool,
    pub running_command_count: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSidePanelsState {
    pub git: GitPanelSummary,
    pub pull_request: Option<PullRequestPanelSummary>,
    pub files: FilePanelSummary,
    pub terminal: TerminalPanelSummary,
    pub pending_operator_requests: Vec<OperatorRequestView>,
}

impl WorkspaceSidePanelsState {
    pub fn pending_op_count(&self) -> usize {
        self.pending_operator_requests
            .iter()
            .filter(|op| op.status.is_pending())
            .count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::NoopHostBridge;

    #[test]
    fn ctrl_shift_n_matches_only_when_terminal_unfocused() {
        assert!(matches_ctrl_shift_n(true, true, false, "n", false));
        assert!(matches_ctrl_shift_n(true, true, false, "N", false));
        assert!(!matches_ctrl_shift_n(true, true, false, "N", true));
        assert!(!matches_ctrl_shift_n(true, false, false, "N", false));
        assert_eq!(ctrl_shift_n_new_local().key, "N");
    }

    #[test]
    fn loop_n_parsing_banner_and_disarm_on_autopilot() {
        assert_eq!(parse_loop_slash_command("/loop"), Some(LoopSlashCommand::Toggle));
        assert_eq!(
            parse_loop_slash_command("/loop 5"),
            Some(LoopSlashCommand::Runs { runs: 5 })
        );
        assert_eq!(
            parse_loop_slash_command("/loop 0"),
            Some(LoopSlashCommand::Runs { runs: 0 })
        );
        assert_eq!(parse_loop_slash_command("/loop 1000"), None);
        assert_eq!(parse_loop_slash_command("/looping"), None);

        let mut state = LoopModeState::default();
        state.arm_with_prompt("Run check".to_string(), Some(3));
        let banner = state.banner(Locale::En, false).expect("banner");
        assert_eq!(banner.title, "Loop · run 1 of 3");
        assert_eq!(banner.control_label, "Loop ×3");

        assert_eq!(
            state.decide_next(Some("r1"), Some(LoopRunStatus::Completed), false, false),
            LoopDecision::Resend
        );
        assert_eq!(
            state.decide_next(Some("r1"), Some(LoopRunStatus::Completed), false, true),
            LoopDecision::Disarm
        );

        let autopilot_banner = state.banner(Locale::En, true).expect("autopilot banner");
        assert!(!autopilot_banner.active);
        assert!(autopilot_banner.title.contains("Autopilot"));
    }

    #[test]
    fn ticketed_asset_preview_validates_strictly_and_rejects_traversal() {
        let preview =
            TicketedAssetPreview::new("/api/assets/tok.sig/diagram.png", 10_000).expect("valid");
        assert!(preview.is_image);
        assert!(!preview.is_expired(9_999));
        assert!(preview.is_expired(10_000));
        assert_eq!(
            preview.resolve_external_url("https://atlas.example.com/").unwrap(),
            "https://atlas.example.com/api/assets/tok.sig/diagram.png"
        );

        assert!(TicketedAssetPreview::new("/api/assets/tok/../../../etc/passwd", 10_000).is_err());
        assert!(TicketedAssetPreview::new("file:///etc/passwd", 10_000).is_err());
        assert!(preview.resolve_external_url("javascript:alert(1)").is_err());

        let bridge = NoopHostBridge::default();
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let fut = preview.open_external("https://atlas.example.com", &bridge);
        let mut pinned = std::pin::pin!(fut);
        match pinned.as_mut().poll(&mut cx) {
            std::task::Poll::Ready(res) => res.expect("open via host bridge"),
            std::task::Poll::Pending => panic!("expected immediate host bridge completion"),
        }
    }

    #[test]
    fn autopilot_settings_batch_notification_toggle_and_concurrency_bounds() {
        let mut settings = AutopilotSettingsModel::default();
        assert!(!settings.batch_notifications_enabled);
        assert!(settings.toggle_batch_notifications());
        assert!(settings.batch_notifications_enabled);
        assert!(settings.set_concurrency(4).is_ok());
        assert!(settings.set_concurrency(5).is_err());
        assert!(settings.set_concurrency(0).is_err());
    }
}
