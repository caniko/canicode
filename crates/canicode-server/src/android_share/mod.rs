//! Strictly isolated `/api/android-share` runtime matching `AndroidShare.ts`,
//! `AndroidShareRoute.ts`, and `AndroidShareQueue.ts`.
//!
//! Zero imports from `orchestration/` and zero coupling to `devices/`.

pub mod queue;
pub mod route;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use chrono::{DateTime, TimeZone, Utc};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, watch};
use uuid::Uuid;

use canicode_protocol::android_share::AndroidSharePolicy;

pub use queue::{
    ActiveShareApproval, AndroidShareCloseReason, AndroidShareQueue, AndroidShareQueueEntry,
    AndroidShareQueueError, AndroidShareReservation, CLAIM_TIMEOUT_MS, EnqueueOutcome,
    PromotionResult, QueueEntryStatus, QueueSnapshot, RevokeResult,
};
pub use route::{
    ANDROID_SHARE_PATH, AndroidShareAuthenticator, AndroidShareRouteState, ConnectionAddresses,
    HEADER_GRANT_EXPIRES_AT, HEADER_SHARE_PEER, StorageAndroidShareAuthenticator,
    VerifiedAndroidShareAuth, android_share_router, extract_raw_ws_ticket, matches_address,
};

pub const ANDROID_SHARE_POLICY_ENV: &str = "CANICODE_ANDROID_SHARE_POLICY";
pub const LOCAL_DEVICE_HOST_ID: &str = "local";

/// Minimal device-settings view required by `AndroidShareService` (no `orchestration/` coupling).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidShareSettingsSnapshot {
    pub enable_device_support: bool,
    pub enable_agent_device_access: bool,
    pub configured_host_ids: Vec<String>,
}

impl Default for AndroidShareSettingsSnapshot {
    fn default() -> Self {
        Self {
            enable_device_support: false,
            enable_agent_device_access: false,
            configured_host_ids: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AndroidShareAdbEndpoint {
    pub host: String,
    pub port: u16,
    pub serial: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AndroidShareTransportSession {
    pub approval_id: String,
    pub device_id: String,
    pub session_id: String,
    pub proof_key_thumbprint: String,
    pub peer_ip: String,
    pub expires_at_ms: i64,
    pub expires_at_iso: String,
    pub adb_endpoint: Option<AndroidShareAdbEndpoint>,
}

#[derive(Clone, Debug)]
pub struct AndroidShareAdmission {
    pub session_id: String,
    pub proof_key_thumbprint: String,
    pub grant_deadline_ms: i64,
    pub expires_at_ms: i64,
    pub now_ms: i64,
}

pub enum AdmissionOutcome {
    Admitted(ActiveSessionLease),
    Disabled,
    Expired,
    Busy,
}

/// Exclusive active session lease with RAII slot release on drop (covers failed async upgrades)
/// and a durable `watch` receiver so stop signals sent before relay startup are never lost.
pub struct ActiveSessionLease {
    pub session: AndroidShareTransportSession,
    stop_rx: watch::Receiver<Option<AndroidShareCloseReason>>,
    live_slot: Arc<StdMutex<Option<LiveSlot>>>,
    armed: bool,
}

impl ActiveSessionLease {
    pub fn is_stopped(&self) -> Option<AndroidShareCloseReason> {
        *self.stop_rx.borrow()
    }

    pub async fn wait_stopped(&mut self) -> AndroidShareCloseReason {
        if let Some(reason) = *self.stop_rx.borrow() {
            return reason;
        }
        let _ = self.stop_rx.wait_for(|v| v.is_some()).await;
        (*self.stop_rx.borrow()).unwrap_or(AndroidShareCloseReason::Revoked)
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ActiveSessionLease {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut guard = self.live_slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = guard.as_ref()
            && slot.session.approval_id == self.session.approval_id
        {
            *guard = None;
        }
    }
}

/// Parses `CANICODE_ANDROID_SHARE_POLICY` strictly.
///
/// - Absent env var -> `(None, None)` (feature disabled -> 404).
/// - Empty or invalid JSON / unknown fields / invalid tunnel IPs -> `(None, Some(reason))` (still 404).
/// - Valid JSON -> `(Some(policy), None)`.
pub fn parse_policy_from_env(
    env: &BTreeMap<String, String>,
) -> (Option<AndroidSharePolicy>, Option<String>) {
    let Some(raw) = env.get(ANDROID_SHARE_POLICY_ENV) else {
        return (None, None);
    };
    if raw.is_empty() {
        return (None, Some("Invalid Android sharing policy.".to_string()));
    }
    match serde_json::from_str::<AndroidSharePolicy>(raw) {
        Ok(policy) => (Some(policy), None),
        Err(_) => (None, Some("Invalid Android sharing policy.".to_string())),
    }
}

pub fn settings_blocker(
    policy: &AndroidSharePolicy,
    settings: &AndroidShareSettingsSnapshot,
) -> Option<String> {
    if !settings.enable_device_support || !settings.enable_agent_device_access {
        return Some("Device support and agent device access must both be enabled.".to_string());
    }
    if policy.peer_id.as_str() == LOCAL_DEVICE_HOST_ID
        || settings
            .configured_host_ids
            .iter()
            .any(|id| id == policy.peer_id.as_str())
    {
        return Some("The Android share host ID is already in use.".to_string());
    }
    None
}

/// Validates a 24-byte ADB protocol header (`CNXN` from local tool, `STLS` from adbd).
/// Rejects plaintext `A_AUTH` or mismatched command/magic/payload length.
pub fn validate_adb_handshake_header(header: &[u8; 24], expected_cmd: &[u8; 4]) -> bool {
    if &header[0..4] != expected_cmd {
        return false;
    }
    let cmd = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let data_len = u32::from_le_bytes([header[12], header[13], header[14], header[15]]);
    let magic = u32::from_le_bytes([header[20], header[21], header[22], header[23]]);
    if magic != !cmd {
        return false;
    }
    let max_len = if expected_cmd == b"CNXN" { 4096 } else { 0 };
    data_len <= max_len
}

fn fmt_ms(ms: i64) -> String {
    let dt: DateTime<Utc> = Utc
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Utc::now);
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

struct LiveSlot {
    session: AndroidShareTransportSession,
    stop_tx: watch::Sender<Option<AndroidShareCloseReason>>,
    last_close_reason: Option<AndroidShareCloseReason>,
}

/// Manages the single exclusive WireGuard Android share transport session.
pub struct AndroidShareService {
    policy: Option<AndroidSharePolicy>,
    static_unavailable: Option<String>,
    settings: Mutex<AndroidShareSettingsSnapshot>,
    live: Arc<StdMutex<Option<LiveSlot>>>,
    /// Fixed effective deadline per `(session_id, jkt, grant_deadline_ms)` so reconnecting
    /// never extends a policy-capped deadline.
    grant_deadlines: StdMutex<BTreeMap<(String, String, i64), i64>>,
    queue: Option<AndroidShareQueue>,
    last_close_reason: Mutex<Option<AndroidShareCloseReason>>,
}

impl AndroidShareService {
    pub fn new(
        env: &BTreeMap<String, String>,
        settings: AndroidShareSettingsSnapshot,
        platform_tools_ok: bool,
        queue: Option<AndroidShareQueue>,
    ) -> Self {
        let (policy, mut unavailable) = parse_policy_from_env(env);
        if policy.is_some() && !platform_tools_ok {
            unavailable =
                Some("Android SDK Platform-Tools 30 or later are required.".to_string());
        }
        Self {
            policy,
            static_unavailable: unavailable,
            settings: Mutex::new(settings),
            live: Arc::new(StdMutex::new(None)),
            grant_deadlines: StdMutex::new(BTreeMap::new()),
            queue,
            last_close_reason: Mutex::new(None),
        }
    }

    pub fn policy(&self) -> Option<&AndroidSharePolicy> {
        self.policy.as_ref()
    }

    pub fn queue(&self) -> Option<&AndroidShareQueue> {
        self.queue.as_ref()
    }

    pub async fn update_settings(&self, new_settings: AndroidShareSettingsSnapshot) {
        let should_stop = self
            .policy
            .as_ref()
            .and_then(|p| settings_blocker(p, &new_settings))
            .is_some();
        *self.settings.lock().await = new_settings;
        if should_stop {
            self.stop(AndroidShareCloseReason::EligibilityLost).await;
        }
    }

    pub async fn disabled_reason(&self) -> Option<String> {
        if let Some(ref reason) = self.static_unavailable {
            return Some(reason.clone());
        }
        let policy = self.policy.as_ref()?;
        let settings = self.settings.lock().await;
        settings_blocker(policy, &settings)
    }

    pub async fn active_session(&self, now_ms: i64) -> Option<AndroidShareTransportSession> {
        let guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .filter(|slot| {
                slot.session.expires_at_ms > now_ms && slot.stop_tx.borrow().is_none()
            })
            .map(|slot| slot.session.clone())
    }

    pub async fn active_approval(&self, now_ms: i64) -> Option<ActiveShareApproval> {
        self.active_session(now_ms).await.map(|s| ActiveShareApproval {
            approval_id: s.approval_id,
            expires_at_ms: s.expires_at_ms,
        })
    }

    pub async fn last_close_reason(&self) -> Option<AndroidShareCloseReason> {
        *self.last_close_reason.lock().await
    }

    /// Reserves the exclusive active session slot. Never extends past the earliest deadline
    /// (`min(input.expires_at_ms, policy_cap_ms, prior_deadline_for_grant)`).
    pub async fn admit_session(&self, input: AndroidShareAdmission) -> AdmissionOutcome {
        let Some(policy) = self.policy.as_ref() else {
            return AdmissionOutcome::Disabled;
        };
        if self.disabled_reason().await.is_some() {
            return AdmissionOutcome::Disabled;
        }

        let policy_cap_ms =
            input.now_ms + i64::from(policy.session_duration_seconds.get()) * 1000;
        let candidate_deadline = input
            .expires_at_ms
            .min(input.grant_deadline_ms)
            .min(policy_cap_ms);

        // Clamp against any previously recorded effective deadline for the same fixed grant
        // so reconnecting cannot extend a policy-limited deadline.
        let deadline_ms = {
            let mut grants = self
                .grant_deadlines
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            grants.retain(|_, &mut exp| exp > input.now_ms);
            let key = (
                input.session_id.clone(),
                input.proof_key_thumbprint.clone(),
                input.grant_deadline_ms,
            );
            let effective = match grants.get(&key).copied() {
                Some(prev) => candidate_deadline.min(prev),
                None => candidate_deadline,
            };
            if effective > input.now_ms {
                grants.insert(key, effective);
            }
            effective
        };

        if deadline_ms <= input.now_ms {
            return AdmissionOutcome::Expired;
        }

        let mut guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            if existing.session.expires_at_ms <= input.now_ms {
                // Evict stale expired slot instead of permanently returning Busy.
                *guard = None;
            } else {
                return AdmissionOutcome::Busy;
            }
        }

        let (stop_tx, stop_rx) = watch::channel(None);
        let session = AndroidShareTransportSession {
            approval_id: Uuid::new_v4().to_string(),
            device_id: policy.peer_id.as_str().to_string(),
            session_id: input.session_id,
            proof_key_thumbprint: input.proof_key_thumbprint,
            peer_ip: policy.phone_address.as_str().to_string(),
            expires_at_ms: deadline_ms,
            expires_at_iso: fmt_ms(deadline_ms),
            adb_endpoint: None,
        };
        *guard = Some(LiveSlot {
            session: session.clone(),
            stop_tx,
            last_close_reason: None,
        });
        AdmissionOutcome::Admitted(ActiveSessionLease {
            session,
            stop_rx,
            live_slot: Arc::clone(&self.live),
            armed: true,
        })
    }

    pub async fn stop(&self, reason: AndroidShareCloseReason) {
        let maybe_session = {
            let mut guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(slot) = guard.as_mut() {
                slot.last_close_reason = Some(reason);
                // Durable watch send: never lost even if relay hasn't started awaiting yet.
                let _ = slot.stop_tx.send(Some(reason));
                Some(slot.session.clone())
            } else {
                None
            }
        };
        *self.last_close_reason.lock().await = Some(reason);
        if let (Some(q), Some(sess)) = (self.queue.as_ref(), maybe_session) {
            let now_ms = Utc::now().timestamp_millis();
            let _ = q
                .revoke_approval(&sess.device_id, &sess.approval_id, sess.expires_at_ms, now_ms)
                .await;
        }
    }

    pub async fn close_lease(
        &self,
        mut lease: ActiveSessionLease,
        reason: AndroidShareCloseReason,
    ) {
        lease.disarm();
        let final_reason = {
            let mut guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(slot) = guard.as_ref()
                && slot.session.approval_id == lease.session.approval_id
            {
                let r = slot.last_close_reason.unwrap_or(reason);
                *guard = None;
                Some(r)
            } else {
                None
            }
        };

        if let Some(final_reason) = final_reason {
            *self.last_close_reason.lock().await = Some(final_reason);
            if let Some(q) = self.queue.as_ref()
                && !matches!(
                    final_reason,
                    AndroidShareCloseReason::Released | AndroidShareCloseReason::ThreadSettled
                )
            {
                let now_ms = Utc::now().timestamp_millis();
                // Scoped strictly to `lease.session.approval_id` — never revokes a newer replacement!
                let _ = q
                    .revoke_approval(
                        &lease.session.device_id,
                        &lease.session.approval_id,
                        lease.session.expires_at_ms,
                        now_ms,
                    )
                    .await;
            }
        }
    }

    /// Runs the WebSocket <-> ephemeral loopback ADB TCP relay enforcing `CNXN` / `STLS`
    /// handshake headers, immediate pre-startup stop visibility, and strict deadline expiry.
    pub async fn run_websocket_relay(&self, mut lease: ActiveSessionLease, socket: WebSocket) {
        if let Some(reason) = lease.is_stopped() {
            self.close_lease(lease, reason).await;
            return;
        }

        let listener = match TcpListener::bind("127.0.0.1:0").await {
            Ok(l) => l,
            Err(_) => {
                self.close_lease(lease, AndroidShareCloseReason::TransportClosed)
                    .await;
                return;
            }
        };
        if let Ok(local_addr) = listener.local_addr() {
            let mut guard = self.live.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(slot) = guard.as_mut()
                && slot.session.approval_id == lease.session.approval_id
            {
                slot.session.adb_endpoint = Some(AndroidShareAdbEndpoint {
                    host: "127.0.0.1".to_string(),
                    port: local_addr.port(),
                    serial: format!("127.0.0.1:{}", local_addr.port()),
                });
            }
        }

        let now_ms = Utc::now().timestamp_millis();
        let remaining_ms = (lease.session.expires_at_ms - now_ms).max(0) as u64;

        let (mut ws_tx, mut ws_rx) = socket.split();
        let reason = tokio::select! {
            r = lease.wait_stopped() => r,
            _ = tokio::time::sleep(Duration::from_millis(remaining_ms)) => AndroidShareCloseReason::Expired,
            r = async {
                // ADB speaks first: reject any phone frame arriving before local tool connects.
                let accept_res = tokio::select! {
                    accepted = listener.accept() => accepted.ok(),
                    early_msg = ws_rx.next() => {
                        let _ = early_msg;
                        None
                    }
                };
                let Some((mut tcp, _)) = accept_res else {
                    return AndroidShareCloseReason::TransportClosed;
                };
                let (mut tcp_rx, mut tcp_tx) = tcp.split();

                let tool_to_phone = async {
                    let mut hdr = [0u8; 24];
                    if tcp_rx.read_exact(&mut hdr).await.is_err() {
                        return;
                    }
                    if !validate_adb_handshake_header(&hdr, b"CNXN") {
                        return;
                    }
                    if ws_tx.send(Message::Binary(hdr.to_vec().into())).await.is_err() {
                        return;
                    }
                    let mut buf = vec![0u8; 16 * 1024];
                    loop {
                        match tcp_rx.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if ws_tx.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                };

                let phone_to_tool = async {
                    let mut hdr = [0u8; 24];
                    let mut filled = 0usize;
                    while let Some(Ok(msg)) = ws_rx.next().await {
                        let Message::Binary(data) = msg else {
                            if matches!(msg, Message::Close(_) | Message::Text(_)) {
                                break;
                            }
                            continue;
                        };
                        let mut slice: &[u8] = &data;
                        if filled < 24 {
                            let take = (24 - filled).min(slice.len());
                            hdr[filled..filled + take].copy_from_slice(&slice[..take]);
                            filled += take;
                            slice = &slice[take..];
                            if filled < 24 {
                                continue;
                            }
                            if !validate_adb_handshake_header(&hdr, b"STLS") {
                                break;
                            }
                            if tcp_tx.write_all(&hdr).await.is_err() {
                                break;
                            }
                        }
                        if !slice.is_empty() && tcp_tx.write_all(slice).await.is_err() {
                            break;
                        }
                    }
                };

                tokio::select! {
                    _ = tool_to_phone => {}
                    _ = phone_to_tool => {}
                }
                AndroidShareCloseReason::TransportClosed
            } => r,
        };

        self.close_lease(lease, reason).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use crate::storage::{Storage, StorageConfig};
    use tower::ServiceExt;

    struct StaticAuth {
        result: Mutex<Option<VerifiedAndroidShareAuth>>,
    }

    #[async_trait::async_trait]
    impl AndroidShareAuthenticator for StaticAuth {
        async fn verify_media_ticket(
            &self,
            _raw_ticket: &str,
            _now_ms: i64,
        ) -> Option<VerifiedAndroidShareAuth> {
            self.result.lock().await.clone()
        }
    }

    fn sample_policy_json() -> String {
        serde_json::json!({
            "peerId": "phone-1",
            "phoneAddress": "10.20.1.3",
            "proxyAddress": "10.20.1.1",
            "serverAddress": "10.20.1.2",
            "origin": "https://phone.example:8443",
            "projectRoot": "/private/project",
            "projectLabel": "Workspace",
            "model": "Pixel 9"
        })
        .to_string()
    }

    fn enabled_settings() -> AndroidShareSettingsSnapshot {
        AndroidShareSettingsSnapshot {
            enable_device_support: true,
            enable_agent_device_access: true,
            configured_host_ids: vec![],
        }
    }

    fn make_req(
        uri: &str,
        remote: &str,
        local: &str,
        host: &str,
        origin: Option<&str>,
        peer: &str,
        grant_expires_at: &str,
    ) -> Request<Body> {
        let mut builder = Request::builder()
            .method("GET")
            .uri(uri)
            .header("host", host)
            .header("upgrade", "websocket")
            .header("connection", "Upgrade")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
            .header("sec-websocket-version", "13")
            .header(HEADER_SHARE_PEER, peer)
            .header(HEADER_GRANT_EXPIRES_AT, grant_expires_at);
        if let Some(o) = origin {
            builder = builder.header("origin", o);
        }
        let mut req = builder.body(Body::empty()).unwrap();
        req.extensions_mut().insert(ConnectionAddresses {
            remote_addr: remote.to_string(),
            local_addr: local.to_string(),
        });
        req
    }

    #[tokio::test]
    async fn disabled_policy_returns_404() {
        let env = BTreeMap::new();
        let service = Arc::new(AndroidShareService::new(&env, enabled_settings(), true, None));
        let auth = Arc::new(StaticAuth {
            result: Mutex::new(None),
        });
        let app = android_share_router(AndroidShareRouteState {
            service,
            authenticator: auth,
            clock_override: None,
        });

        let req = make_req(
            "/api/android-share?wsTicket=aaa.bbb",
            "10.20.1.1",
            "10.20.1.2",
            "phone.example:8443",
            Some("https://phone.example:8443"),
            "10.20.1.3",
            "2099-01-01T00:00:00Z",
        );
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn proxy_local_origin_host_peer_and_ticket_checks() {
        let mut env = BTreeMap::new();
        env.insert(ANDROID_SHARE_POLICY_ENV.to_string(), sample_policy_json());
        let service = Arc::new(AndroidShareService::new(&env, enabled_settings(), true, None));
        let now_ms = 1_700_000_000_000i64;
        let auth = Arc::new(StaticAuth {
            result: Mutex::new(Some(VerifiedAndroidShareAuth {
                session_id: "sess-1".into(),
                proof_key_thumbprint: "jkt-1".into(),
                expires_at_ms: now_ms + 600_000,
            })),
        });
        let state = AndroidShareRouteState {
            service,
            authenticator: auth.clone(),
            clock_override: Some(Arc::new(move || now_ms)),
        };
        let app = android_share_router(state);
        let future_grant = fmt_ms(now_ms + 120_000);

        let r1 = app
            .clone()
            .oneshot(make_req(
                "/api/android-share?wsTicket=aaa.bbb",
                "10.20.1.99",
                "10.20.1.2",
                "phone.example:8443",
                Some("https://phone.example:8443"),
                "10.20.1.3",
                &future_grant,
            ))
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::FORBIDDEN);

        let r2 = app
            .clone()
            .oneshot(make_req(
                "/api/android-share?wsTicket=aaa.bbb",
                "10.20.1.1",
                "10.20.1.99",
                "phone.example:8443",
                Some("https://phone.example:8443"),
                "10.20.1.3",
                &future_grant,
            ))
            .await
            .unwrap();
        assert_eq!(r2.status(), StatusCode::FORBIDDEN);

        let r3 = app
            .clone()
            .oneshot(make_req(
                "/api/android-share?wsTicket=aaa.bbb",
                "10.20.1.1",
                "10.20.1.2",
                "phone.example:8443",
                Some("https://evil.example"),
                "10.20.1.3",
                &future_grant,
            ))
            .await
            .unwrap();
        assert_eq!(r3.status(), StatusCode::FORBIDDEN);

        let expired_grant = fmt_ms(now_ms - 1_000);
        let r4 = app
            .clone()
            .oneshot(make_req(
                "/api/android-share?wsTicket=aaa.bbb",
                "::ffff:10.20.1.1",
                "::ffff:10.20.1.2",
                "phone.example:8443",
                Some("https://phone.example:8443"),
                "10.20.1.3",
                &expired_grant,
            ))
            .await
            .unwrap();
        assert_eq!(r4.status(), StatusCode::FORBIDDEN);

        let r5 = app
            .clone()
            .oneshot(make_req(
                "/api/android-share?wsTicket=aaa.bbb&extra=1",
                "::ffff:10.20.1.1",
                "::ffff:10.20.1.2",
                "phone.example:8443",
                Some("https://phone.example:8443"),
                "10.20.1.3",
                &future_grant,
            ))
            .await
            .unwrap();
        assert_eq!(r5.status(), StatusCode::UNAUTHORIZED);

        *auth.result.lock().await = None;
        let r6 = app
            .oneshot(make_req(
                "/api/android-share?wsTicket=aaa.bbb",
                "::ffff:10.20.1.1",
                "::ffff:10.20.1.2",
                "phone.example:8443",
                Some("https://phone.example:8443"),
                "10.20.1.3",
                &future_grant,
            ))
            .await
            .unwrap();
        assert_eq!(r6.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn fifo_90s_claim_disconnect_during_claim_and_late_callback_after_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(StorageConfig::file(dir.path().join("statev2.sqlite"))).unwrap();
        let policy: AndroidSharePolicy = serde_json::from_str(&sample_policy_json()).unwrap();
        let queue = AndroidShareQueue::new(storage, policy);

        let t0 = 1_700_000_000_000i64;
        let share_a = ActiveShareApproval {
            approval_id: "approval-A".to_string(),
            expires_at_ms: t0 + 600_000,
        };

        let e1 = queue
            .enqueue("phone-1", "thread-1", "/private/project", None, Some(share_a.clone()), t0)
            .await
            .unwrap();
        assert!(matches!(e1, EnqueueOutcome::Queued { position: 1, .. }));

        let e2 = queue
            .enqueue("phone-1", "thread-2", "/private/project", None, Some(share_a.clone()), t0 + 10)
            .await
            .unwrap();
        assert!(matches!(e2, EnqueueOutcome::Queued { position: 2, .. }));

        assert!(matches!(
            queue
                .enqueue("phone-1", "thread-3", "/other/project", None, Some(share_a.clone()), t0 + 20)
                .await,
            Err(AndroidShareQueueError::PolicyMismatch { .. })
        ));

        let p1 = queue
            .promote_next("phone-1", Some(share_a.clone()), |_| true, t0 + 100)
            .await
            .unwrap();
        let res_id_1 = p1.reservation_id.expect("thread-1 should receive offer");
        assert_eq!(p1.promoted.as_ref().unwrap().thread_id, "thread-1");
        assert_eq!(
            p1.promoted.as_ref().unwrap().claim_expires_at,
            Some(fmt_ms(t0 + 100 + CLAIM_TIMEOUT_MS))
        );

        // Disconnect during claim (active_share=None): claim fails, approval-A revoked, thread-1 returns to head.
        let err = queue
            .claim("phone-1", "thread-1", &res_id_1, None, t0 + 5_000)
            .await
            .unwrap_err();
        assert!(matches!(err, AndroidShareQueueError::ReservationConflict { .. }));
        assert!(queue.is_approval_revoked("phone-1", "approval-A").await.unwrap());

        // Late callback trying to re-promote with revoked approval-A MUST NOT offer.
        let late = queue
            .promote_next("phone-1", Some(share_a.clone()), |_| true, t0 + 6_000)
            .await
            .unwrap();
        assert!(late.promoted.is_none());

        // Fresh manual approval-B promotes thread-1 (preserved FIFO head).
        let share_b = ActiveShareApproval {
            approval_id: "approval-B".to_string(),
            expires_at_ms: t0 + 600_000,
        };
        let p2 = queue
            .promote_next("phone-1", Some(share_b.clone()), |_| true, t0 + 7_000)
            .await
            .unwrap();
        let res_id_2 = p2.reservation_id.expect("thread-1 promoted on B");
        assert_ne!(res_id_2, res_id_1);
        assert_eq!(p2.promoted.unwrap().thread_id, "thread-1");

        // Stale late claim callback for A MUST fail AND MUST NOT revoke newer approval-B!
        assert!(
            queue
                .claim("phone-1", "thread-1", &res_id_1, Some(share_a.clone()), t0 + 7_100)
                .await
                .is_err()
        );
        assert!(
            !queue.is_approval_revoked("phone-1", "approval-B").await.unwrap(),
            "stale callback for A must NOT revoke newer approval B"
        );

        // If approval-A's replacement B is recorded revoked directly, claiming B MUST fail.
        let share_c = ActiveShareApproval {
            approval_id: "approval-C".to_string(),
            expires_at_ms: t0 + 600_000,
        };
        // First let B's 90s claim window expire -> thread-2 promoted on B.
        let p3 = queue
            .promote_next(
                "phone-1",
                Some(share_b.clone()),
                |_| true,
                t0 + 7_000 + CLAIM_TIMEOUT_MS + 1,
            )
            .await
            .unwrap();
        assert_eq!(p3.expired.len(), 1);
        assert_eq!(p3.expired[0].thread_id, "thread-1");
        let res_id_3 = p3.reservation_id.expect("thread-2 promoted after 90s timeout");
        assert_eq!(p3.promoted.unwrap().thread_id, "thread-2");

        // Record B revoked BEFORE thread-2 claims: claim MUST fail!
        queue
            .record_revoked_approval("phone-1", "approval-B", share_b.expires_at_ms)
            .await
            .unwrap();
        assert!(
            queue
                .claim(
                    "phone-1",
                    "thread-2",
                    &res_id_3,
                    Some(share_b.clone()),
                    t0 + 7_000 + CLAIM_TIMEOUT_MS + 500
                )
                .await
                .is_err(),
            "revoked offer must NOT be claimable"
        );

        // Fresh approval C promotes thread-2; atomic revoke_approval(A) MUST NOT touch C!
        let p4 = queue
            .promote_next("phone-1", Some(share_c.clone()), |_| true, t0 + 105_000)
            .await
            .unwrap();
        let res_id_4 = p4.reservation_id.expect("thread-2 promoted under approval-C");
        queue
            .revoke_approval("phone-1", "approval-A", share_a.expires_at_ms, t0 + 105_100)
            .await
            .unwrap();
        assert!(!queue.is_approval_revoked("phone-1", "approval-C").await.unwrap());
        let claimed = queue
            .claim("phone-1", "thread-2", &res_id_4, Some(share_c), t0 + 105_200)
            .await
            .expect("old approval cleanup must not interrupt newer replacement session");
        assert_eq!(claimed.thread_id, "thread-2");
    }

    #[tokio::test]
    async fn real_storage_authenticator_dpop_no_reconnect_extension_raii_drop_and_early_stop() {
        use crate::auth::{
            AuthService, AuthServiceConfig, ServerMode, ServerSecretStore, WebSocketTicketClaims,
            fmt_iso,
        };
        use canicode_protocol::auth::{AuthEnvironmentScope, AuthWebSocketTicketUse};
        use chrono::Duration as ChronoDuration;

        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(StorageConfig::file(dir.path().join("statev2.sqlite"))).unwrap();
        let secrets = Arc::new(ServerSecretStore::new(dir.path().join("secrets")).unwrap());
        let auth_svc = AuthService::new(
            storage.clone(),
            secrets.clone(),
            AuthServiceConfig {
                mode: ServerMode::Web,
                host: Some("10.20.1.2".to_string()),
                port: 8443,
                state_dir: dir.path().to_path_buf(),
                environment_id: "env-test".to_string(),
                development: true,
                extra_trusted_origins: vec![],
            },
        )
        .unwrap();

        let now = Utc::now();
        let now_ms = now.timestamp_millis();
        let session_exp = now + ChronoDuration::seconds(3600);
        let scopes_json =
            serde_json::to_string(&vec![AuthEnvironmentScope::OrchestrationOperate]).unwrap();

        storage
            .write::<_, crate::storage::StorageError, _>({
                let scopes_json = scopes_json.clone();
                let issued_iso = fmt_iso(now);
                let exp_iso = fmt_iso(session_exp);
                move |conn| {
                    conn.execute(
                        "INSERT INTO auth_sessions
                         (session_id, subject, scopes, method, client_device_type, client_os, issued_at, expires_at, proof_key_thumbprint)
                         VALUES ('sess-android', 'mobile-user', ?1, 'dpop-access-token', 'mobile', 'Android', ?2, ?3, 'jkt-mobile-1')",
                        rusqlite::params![scopes_json, issued_iso, exp_iso],
                    )?;
                    Ok(())
                }
            })
            .await
            .unwrap();

        let authenticator =
            StorageAndroidShareAuthenticator::from_auth_service(storage.clone(), &auth_svc)
                .unwrap();
        let signer = crate::auth::secrets::PayloadSigner::from_secret(
            secrets
                .get_or_create_random(crate::auth::SERVER_SIGNING_SECRET_NAME, 32)
                .unwrap()
                .to_vec(),
        );

        // Missing jkt (`None`) MUST be rejected!
        let missing_jkt_ticket = signer
            .sign_json(&WebSocketTicketClaims {
                v: 1,
                kind: "websocket".into(),
                sid: "sess-android".into(),
                aud: Some(AuthWebSocketTicketUse::Media),
                jkt: None,
                iat: now_ms,
                exp: now_ms + 300_000,
            })
            .unwrap();
        assert!(
            authenticator
                .verify_media_ticket(&missing_jkt_ticket, now_ms)
                .await
                .is_none(),
            "ticket with jkt=None MUST NOT pass DPoP thumbprint verification"
        );

        // Valid matching jkt passes.
        let media_ticket = signer
            .sign_json(&WebSocketTicketClaims {
                v: 1,
                kind: "websocket".into(),
                sid: "sess-android".into(),
                aud: Some(AuthWebSocketTicketUse::Media),
                jkt: Some("jkt-mobile-1".into()),
                iat: now_ms,
                exp: now_ms + 3_000_000,
            })
            .unwrap();
        let verified = authenticator
            .verify_media_ticket(&media_ticket, now_ms)
            .await
            .expect("valid Android media ticket must authenticate");

        // Policy-limited deadline (1800s < grant/ticket 3000s): reconnect 60s later MUST NOT extend it!
        let mut env = BTreeMap::new();
        env.insert(ANDROID_SHARE_POLICY_ENV.to_string(), sample_policy_json());
        let service = Arc::new(AndroidShareService::new(&env, enabled_settings(), true, None));
        let long_grant = now_ms + 3_000_000;

        let lease1 = match service
            .admit_session(AndroidShareAdmission {
                session_id: verified.session_id.clone(),
                proof_key_thumbprint: verified.proof_key_thumbprint.clone(),
                grant_deadline_ms: long_grant,
                expires_at_ms: long_grant.min(verified.expires_at_ms),
                now_ms,
            })
            .await
        {
            AdmissionOutcome::Admitted(l) => l,
            _ => panic!("first admission should succeed"),
        };
        let first_policy_deadline = now_ms + 1_800_000;
        assert_eq!(lease1.session.expires_at_ms, first_policy_deadline);

        // Stop called BEFORE relay awaits MUST be durably visible on lease1!
        service.stop(AndroidShareCloseReason::Revoked).await;
        assert_eq!(lease1.is_stopped(), Some(AndroidShareCloseReason::Revoked));

        // Dropping lease1 without calling close_lease (e.g. failed async WS upgrade) MUST free the slot!
        drop(lease1);

        // Reconnect 60s later with the SAME grant: MUST be admitted (slot freed on drop) AND
        // deadline MUST remain clamped to `first_policy_deadline` (NOT extended by 60s)!
        let lease2 = match service
            .admit_session(AndroidShareAdmission {
                session_id: verified.session_id.clone(),
                proof_key_thumbprint: verified.proof_key_thumbprint.clone(),
                grant_deadline_ms: long_grant,
                expires_at_ms: long_grant.min(verified.expires_at_ms),
                now_ms: now_ms + 60_000,
            })
            .await
        {
            AdmissionOutcome::Admitted(l) => l,
            _ => panic!("reconnect after dropped lease must succeed"),
        };
        assert_eq!(
            lease2.session.expires_at_ms, first_policy_deadline,
            "reconnect MUST NOT extend policy-limited deadline"
        );

        // Concurrent admission while lease2 is live -> Busy.
        assert!(matches!(
            service
                .admit_session(AndroidShareAdmission {
                    session_id: verified.session_id.clone(),
                    proof_key_thumbprint: verified.proof_key_thumbprint.clone(),
                    grant_deadline_ms: long_grant,
                    expires_at_ms: long_grant,
                    now_ms: now_ms + 61_000,
                })
                .await,
            AdmissionOutcome::Busy
        ));

        service
            .close_lease(lease2, AndroidShareCloseReason::Released)
            .await;
    }

    #[test]
    fn adb_handshake_header_validation() {
        let mut cnxn = [0u8; 24];
        cnxn[0..4].copy_from_slice(b"CNXN");
        let cmd = u32::from_le_bytes(*b"CNXN");
        cnxn[12..16].copy_from_slice(&128u32.to_le_bytes());
        cnxn[20..24].copy_from_slice(&(!cmd).to_le_bytes());
        assert!(validate_adb_handshake_header(&cnxn, b"CNXN"));
        assert!(!validate_adb_handshake_header(&cnxn, b"STLS"));

        let mut auth = [0u8; 24];
        auth[0..4].copy_from_slice(b"AUTH");
        let auth_cmd = u32::from_le_bytes(*b"AUTH");
        auth[20..24].copy_from_slice(&(!auth_cmd).to_le_bytes());
        assert!(!validate_adb_handshake_header(&auth, b"STLS"));
        assert!(!validate_adb_handshake_header(&auth, b"CNXN"));
    }
}
