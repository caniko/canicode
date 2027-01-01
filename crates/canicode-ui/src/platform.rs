use std::pin::Pin;
use std::task::{Context, Poll};

use canicode_protocol::environment::ScopedThreadRef;
use canicode_protocol::primitives::EnvironmentId;
use futures_channel::mpsc;
use futures_util::Stream;
use serde::{Deserialize, Serialize};
use t3_client::transport::{PlatformFuture, PlatformSendSync, boxed_platform_future};
use thiserror::Error;

/// Notification payload delivered across [`HostBridge::notify_desktop`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotification {
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_ref: Option<ScopedThreadRef>,
    #[serde(default)]
    pub urgent: bool,
}

/// Signal emitted by the host shell when connection configs/credentials change out-of-band
/// (e.g. tray menu, deep-link pairing, keychain refresh, or `connections.json` file watch).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReloadConnectionsEvent {
    ReloadAll,
    ReloadEnvironment(EnvironmentId),
}

/// Sender half owned by the host runtime to trigger UI connection reloads.
#[derive(Clone, Debug)]
pub struct ReloadConnectionsSender {
    tx: mpsc::UnboundedSender<ReloadConnectionsEvent>,
}

impl ReloadConnectionsSender {
    pub fn send(&self, event: ReloadConnectionsEvent) -> Result<(), HostBridgeError> {
        self.tx
            .unbounded_send(event)
            .map_err(|_| HostBridgeError::Unavailable("reload connections channel closed".to_owned()))
    }
}

/// Stream returned by [`HostBridge::reload_connections_stream`].
#[derive(Debug)]
pub struct ReloadConnectionsStream {
    rx: mpsc::UnboundedReceiver<ReloadConnectionsEvent>,
}

impl ReloadConnectionsStream {
    pub fn channel() -> (ReloadConnectionsSender, Self) {
        let (tx, rx) = mpsc::unbounded();
        (ReloadConnectionsSender { tx }, Self { rx })
    }

    pub fn closed() -> Self {
        let (tx, rx) = mpsc::unbounded();
        drop(tx);
        Self { rx }
    }
}

impl Stream for ReloadConnectionsStream {
    type Item = ReloadConnectionsEvent;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.rx).poll_next(cx)
    }
}

#[derive(Debug, Error)]
pub enum HostBridgeError {
    #[error("rejected external URL `{url}`: {reason}")]
    InvalidUrl { url: String, reason: String },
    #[error("host notification failed: {0}")]
    NotificationFailed(String),
    #[error("host capability unavailable: {0}")]
    Unavailable(String),
}

/// One-way UI-to-host platform boundary implemented by Desktop (`canicode-gpui`) or host shells.
pub trait HostBridge: PlatformSendSync {
    fn open_external_url<'a>(
        &'a self,
        url: &'a str,
    ) -> PlatformFuture<'a, Result<(), HostBridgeError>>;

    fn notify_desktop<'a>(
        &'a self,
        notification: DesktopNotification,
    ) -> PlatformFuture<'a, Result<(), HostBridgeError>>;

    fn reload_connections_stream(&self) -> ReloadConnectionsStream;

    fn confirm_quit_enabled(&self) -> bool;
}

/// Validates that an external URL uses an explicit safe scheme (`http`, `https`, or `mailto`).
pub fn validate_external_url(url: &str) -> Result<(), HostBridgeError> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:")
    {
        Ok(())
    } else {
        Err(HostBridgeError::InvalidUrl {
            url: trimmed.to_owned(),
            reason: "only http://, https://, and mailto: URLs may be opened externally".to_owned(),
        })
    }
}

/// Headless / test [`HostBridge`] implementation with zero OS side effects.
#[derive(Clone, Debug, Default)]
pub struct NoopHostBridge {
    confirm_quit: bool,
}

impl NoopHostBridge {
    pub const fn new(confirm_quit: bool) -> Self {
        Self { confirm_quit }
    }
}

impl HostBridge for NoopHostBridge {
    fn open_external_url<'a>(
        &'a self,
        url: &'a str,
    ) -> PlatformFuture<'a, Result<(), HostBridgeError>> {
        let validation = validate_external_url(url);
        boxed_platform_future(async move { validation })
    }

    fn notify_desktop<'a>(
        &'a self,
        _notification: DesktopNotification,
    ) -> PlatformFuture<'a, Result<(), HostBridgeError>> {
        boxed_platform_future(async { Ok(()) })
    }

    fn reload_connections_stream(&self) -> ReloadConnectionsStream {
        ReloadConnectionsStream::closed()
    }

    fn confirm_quit_enabled(&self) -> bool {
        self.confirm_quit
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{Context, Poll, Waker};

    fn poll_ready<F: std::future::Future>(future: F) -> F::Output {
        let mut cx = Context::from_waker(Waker::noop());
        let mut pinned = std::pin::pin!(future);
        match pinned.as_mut().poll(&mut cx) {
            Poll::Ready(out) => out,
            Poll::Pending => panic!("expected immediate readiness in unit test"),
        }
    }

    #[test]
    fn host_bridge_rejects_unsafe_url_schemes_and_streams_reload_events() {
        let bridge = NoopHostBridge::new(true);
        assert!(bridge.confirm_quit_enabled());
        assert!(poll_ready(bridge.open_external_url("https://canicode.dev")).is_ok());
        assert!(poll_ready(bridge.open_external_url("javascript:alert(1)")).is_err());
        assert!(poll_ready(bridge.notify_desktop(DesktopNotification {
            title: "Test".to_owned(),
            body: "Ready".to_owned(),
            thread_ref: None,
            urgent: false,
        }))
        .is_ok());

        let (tx, mut rx) = ReloadConnectionsStream::channel();
        tx.send(ReloadConnectionsEvent::ReloadAll).expect("send");
        let mut cx = Context::from_waker(Waker::noop());
        assert_eq!(
            Pin::new(&mut rx).poll_next(&mut cx),
            Poll::Ready(Some(ReloadConnectionsEvent::ReloadAll))
        );
    }
}
