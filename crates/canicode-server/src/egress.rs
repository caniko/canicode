//! Audited outbound HTTP/WebSocket egress connector (`OutboundConnector` + `CANICODE_EGRESS_AUDIT_LOG`).
//!
//! Routes outbound server traffic through one central connector that:
//! - Enforces peer-URL transport verification (HTTPS, loopback, or kernel-verified WireGuard
//!   constrained by `CANICODE_WG_CIDRS` via `canicode_native::wg_route`)
//! - Strips query strings, credentials, headers, and payloads before writing JSONL audit records
//!   when `CANICODE_EGRESS_AUDIT_LOG` is configured
//! - Uses `reqwest` with `rustls-tls` and HTTP/1.1-safe timeouts.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use canicode_native::wg_route::{self, RouteOptions, Transport, Verification};
use chrono::Utc;
use reqwest::{Client, Method, Response};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

/// Environment variable specifying an append-only JSONL file for redacted egress audit entries.
pub const EGRESS_AUDIT_LOG_ENV: &str = "CANICODE_EGRESS_AUDIT_LOG";

/// Environment variable carrying comma/whitespace-separated allowed WireGuard CIDRs.
pub const WG_CIDRS_ENV: &str = "CANICODE_WG_CIDRS";

/// Environment variable selecting a specific WireGuard interface.
pub const WG_INTERFACE_ENV: &str = "CANICODE_WG_INTERFACE";

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Error)]
pub enum EgressError {
    #[error("invalid outbound URL: {0}")]
    InvalidUrl(String),
    #[error("outbound URL rejected by transport policy ({transport:?}): {diagnostic}")]
    PolicyRejected {
        transport: Transport,
        diagnostic: String,
    },
    #[error("invalid WireGuard route configuration: {0}")]
    InvalidRouteConfig(String),
    #[error("HTTP client error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("egress audit log I/O error: {0}")]
    AuditIo(#[from] std::io::Error),
}

/// Outbound policy applied before opening a connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EgressPolicy {
    /// Require HTTPS, loopback, or a kernel-verified WireGuard route (honoring `CANICODE_WG_CIDRS`).
    VerifiedPeerTransport,
    /// Allow standard HTTP/HTTPS URLs while still logging every outbound target to the audit log.
    StandardHttp,
}

/// Redacted single-line JSONL record written to `CANICODE_EGRESS_AUDIT_LOG`.
/// Never includes query parameters, userinfo, headers, credentials, or body contents.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EgressAuditRecord {
    pub timestamp: String,
    pub purpose: String,
    pub method: String,
    pub scheme: String,
    pub host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub path: String,
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_ip: Option<IpAddr>,
    pub allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<String>,
}

/// Serialized append-only JSONL audit writer for `CANICODE_EGRESS_AUDIT_LOG`.
#[derive(Clone)]
pub struct EgressAuditSink {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl EgressAuditSink {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn from_env() -> Option<Self> {
        egress_audit_log_path_from_env().map(Self::new)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn record(&self, entry: &EgressAuditRecord) -> Result<(), std::io::Error> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = self.path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        let mut opts = OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&self.path)?;
        let line = serde_json::to_string(entry)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        writeln!(file, "{line}")?;
        file.flush()?;
        Ok(())
    }
}

/// Reads `CANICODE_EGRESS_AUDIT_LOG` from process environment.
pub fn egress_audit_log_path_from_env() -> Option<PathBuf> {
    std::env::var_os(EGRESS_AUDIT_LOG_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Configuration for [`OutboundConnector`].
#[derive(Clone, Debug)]
pub struct OutboundConnectorConfig {
    pub policy: EgressPolicy,
    pub route_options: RouteOptions,
    pub audit_log_path: Option<PathBuf>,
    pub connect_timeout: Duration,
    pub request_timeout: Duration,
    pub follow_redirects: bool,
}

impl Default for OutboundConnectorConfig {
    fn default() -> Self {
        Self {
            policy: EgressPolicy::VerifiedPeerTransport,
            route_options: RouteOptions::default(),
            audit_log_path: None,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            follow_redirects: false,
        }
    }
}

impl OutboundConnectorConfig {
    pub fn from_env(policy: EgressPolicy) -> Result<Self, EgressError> {
        let route_options = RouteOptions::from_env()
            .map_err(|e| EgressError::InvalidRouteConfig(e.to_string()))?;
        Ok(Self {
            policy,
            route_options,
            audit_log_path: egress_audit_log_path_from_env(),
            ..Self::default()
        })
    }
}

/// Centralized outbound HTTP connector with route verification and JSONL egress auditing.
#[derive(Clone)]
pub struct OutboundConnector {
    client: Client,
    policy: EgressPolicy,
    route_options: RouteOptions,
    audit: Option<EgressAuditSink>,
}

impl OutboundConnector {
    pub fn new(config: OutboundConnectorConfig) -> Result<Self, EgressError> {
        let mut builder = Client::builder()
            .connect_timeout(config.connect_timeout)
            .timeout(config.request_timeout)
            .http1_only()
            .no_proxy();
        if !config.follow_redirects {
            builder = builder.redirect(reqwest::redirect::Policy::none());
        }
        let client = builder.build()?;
        Ok(Self {
            client,
            policy: config.policy,
            route_options: config.route_options,
            audit: config.audit_log_path.map(EgressAuditSink::new),
        })
    }

    pub fn from_env(policy: EgressPolicy) -> Result<Self, EgressError> {
        Self::new(OutboundConnectorConfig::from_env(policy)?)
    }

    pub fn audit_log_path(&self) -> Option<&Path> {
        self.audit.as_ref().map(EgressAuditSink::path)
    }

    pub fn route_options(&self) -> &RouteOptions {
        &self.route_options
    }

    /// Evaluates transport policy for `raw_url` without issuing a network request.
    pub fn verify_url(&self, raw_url: &str) -> Result<(Url, Verification), EgressError> {
        let parsed = Url::parse(raw_url).map_err(|e| EgressError::InvalidUrl(e.to_string()))?;
        if !matches!(parsed.scheme(), "http" | "https" | "ws" | "wss") {
            return Err(EgressError::InvalidUrl(format!(
                "unsupported scheme `{}`",
                parsed.scheme()
            )));
        }
        let mut http_equiv = parsed.clone();
        if http_equiv.scheme() == "ws" {
            let _ = http_equiv.set_scheme("http");
        } else if http_equiv.scheme() == "wss" {
            let _ = http_equiv.set_scheme("https");
        }
        // Strip credentials/query/fragment before passing into route verifier.
        let _ = http_equiv.set_username("");
        let _ = http_equiv.set_password(None);
        http_equiv.set_query(None);
        http_equiv.set_fragment(None);

        let verification = match self.policy {
            EgressPolicy::VerifiedPeerTransport => {
                wg_route::verify_peer_url(http_equiv.as_str(), &self.route_options)
            }
            EgressPolicy::StandardHttp => Verification {
                allowed: true,
                transport: if matches!(parsed.scheme(), "https" | "wss") {
                    Transport::Https
                } else {
                    Transport::Loopback
                },
                interface: None,
                resolved_ip: None,
                diagnostic: "standard http egress".to_string(),
            },
        };
        Ok((parsed, verification))
    }

    /// Sends an audited outbound HTTP request, rejecting disallowed transports and recording
    /// redacted metadata to `CANICODE_EGRESS_AUDIT_LOG` when configured.
    pub async fn send(
        &self,
        purpose: &str,
        method: Method,
        raw_url: &str,
        configure: impl FnOnce(reqwest::RequestBuilder) -> reqwest::RequestBuilder,
    ) -> Result<Response, EgressError> {
        let (parsed, verification) = self.verify_url(raw_url)?;
        if !verification.allowed {
            self.write_audit(&parsed, purpose, method.as_str(), &verification, None, Some(verification.diagnostic.clone()))?;
            return Err(EgressError::PolicyRejected {
                transport: verification.transport,
                diagnostic: verification.diagnostic,
            });
        }

        let builder = configure(self.client.request(method.clone(), parsed.clone()));
        match builder.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                self.write_audit(&parsed, purpose, method.as_str(), &verification, Some(status), None)?;
                Ok(resp)
            }
            Err(err) => {
                let scrubbed = format!("request failed (connect={}, timeout={})", err.is_connect(), err.is_timeout());
                let _ = self.write_audit(&parsed, purpose, method.as_str(), &verification, err.status().map(|s| s.as_u16()), Some(scrubbed));
                Err(EgressError::Http(err))
            }
        }
    }

    /// Audits an outbound non-reqwest connection attempt (e.g. WebSocket dial) and enforces transport policy.
    pub fn audit_and_authorize(
        &self,
        purpose: &str,
        method: &str,
        raw_url: &str,
    ) -> Result<Verification, EgressError> {
        let (parsed, verification) = self.verify_url(raw_url)?;
        if !verification.allowed {
            self.write_audit(
                &parsed,
                purpose,
                method,
                &verification,
                None,
                Some(verification.diagnostic.clone()),
            )?;
            return Err(EgressError::PolicyRejected {
                transport: verification.transport,
                diagnostic: verification.diagnostic,
            });
        }
        self.write_audit(&parsed, purpose, method, &verification, None, None)?;
        Ok(verification)
    }

    fn write_audit(
        &self,
        url: &Url,
        purpose: &str,
        method: &str,
        verification: &Verification,
        status: Option<u16>,
        diagnostic: Option<String>,
    ) -> Result<(), std::io::Error> {
        let Some(ref sink) = self.audit else {
            return Ok(());
        };
        let record = EgressAuditRecord {
            timestamp: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            purpose: purpose.to_string(),
            method: method.to_string(),
            scheme: url.scheme().to_string(),
            host: url.host_str().unwrap_or("").to_string(),
            port: url.port_or_known_default(),
            // Path only — query string and fragment are intentionally excluded to avoid leaking tokens/tickets.
            path: url.path().to_string(),
            transport: transport_label(verification.transport).to_string(),
            resolved_ip: verification.resolved_ip,
            allowed: verification.allowed,
            status,
            diagnostic,
        };
        sink.record(&record)
    }
}

const fn transport_label(transport: Transport) -> &'static str {
    match transport {
        Transport::Https => "https",
        Transport::Loopback => "loopback",
        Transport::Wireguard => "wireguard",
        Transport::Rejected => "rejected",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::get};
    use tempfile::TempDir;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn egress_audit_logs_allowed_loopback_and_rejected_plain_http_without_query_leaks() {
        let dir = TempDir::new().unwrap();
        let audit_path = dir.path().join("egress-audit.jsonl");

        // Local test server on loopback.
        let app = Router::new().route("/ping", get(|| async { "pong" }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let connector = OutboundConnector::new(OutboundConnectorConfig {
            policy: EgressPolicy::VerifiedPeerTransport,
            route_options: RouteOptions::default(),
            audit_log_path: Some(audit_path.clone()),
            ..OutboundConnectorConfig::default()
        })
        .unwrap();

        // 1. Allowed loopback request with sensitive query token -> succeeds, query redacted in audit log.
        let url = format!("http://127.0.0.1:{}/ping?wsTicket=SUPER_SECRET_TOKEN", addr.port());
        let resp = connector
            .send("health-probe", Method::GET, &url, |r| {
                r.header("authorization", "Bearer ALSO_SECRET")
            })
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);

        // 2. Disallowed plaintext non-loopback non-WG IP -> rejected & audited.
        let err = connector
            .send(
                "peer-call",
                Method::POST,
                "http://203.0.113.10:8080/api/secret?token=LEAK_ME",
                |r| r,
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            EgressError::PolicyRejected {
                transport: Transport::Rejected,
                ..
            }
        ));

        let raw_log = fs::read_to_string(&audit_path).unwrap();
        assert!(!raw_log.contains("SUPER_SECRET_TOKEN"));
        assert!(!raw_log.contains("ALSO_SECRET"));
        assert!(!raw_log.contains("LEAK_ME"));

        let entries: Vec<EgressAuditRecord> = raw_log
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(entries.len(), 2);

        assert!(entries[0].allowed);
        assert_eq!(entries[0].purpose, "health-probe");
        assert_eq!(entries[0].host, "127.0.0.1");
        assert_eq!(entries[0].path, "/ping");
        assert_eq!(entries[0].transport, "loopback");
        assert_eq!(entries[0].status, Some(200));

        assert!(!entries[1].allowed);
        assert_eq!(entries[1].purpose, "peer-call");
        assert_eq!(entries[1].host, "203.0.113.10");
        assert_eq!(entries[1].path, "/api/secret");
        assert_eq!(entries[1].transport, "rejected");
        assert_eq!(entries[1].status, None);

        server_task.abort();
    }
}
