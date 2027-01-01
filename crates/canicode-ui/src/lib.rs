#![forbid(unsafe_code)]

//! UI boundary layer sitting strictly above `t3-client` and `t3-terminal` and below host shells.
//!
//! Host-specific side effects (external URL launch, OS desktop notifications, connection reload
//! signals, quit confirmation policy) cross into the UI exclusively through [`platform::HostBridge`].

pub mod canicode_ext;
pub mod perf_metrics;
pub mod platform;
pub mod projection;
pub mod sidebar_view;
pub mod timeline_projector;
pub mod timeline_view;
pub mod workspace;

pub use platform::{
    DesktopNotification, HostBridge, HostBridgeError, NoopHostBridge, ReloadConnectionsEvent,
    ReloadConnectionsSender, ReloadConnectionsStream,
};
pub use workspace::{
    ComposerSubmitOutcome, DesktopWorkspaceModel, WorkspaceRoute, WorkspaceShortcutAction,
};
#[cfg(feature = "gpui")]
pub use workspace::{CanicodeWorkspaceView, LocalFeedbackCallback, QuitCallback, WorkspaceCallbacks};
