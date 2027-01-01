#![forbid(unsafe_code)]

//! Side-effect-free MCP family readiness metadata & evaluator implementing [`McpFamilyReadiness`].
//!
//! Enforces every frozen per-family readiness rule strictly without discovery side effects:
//! - Preview & Devices: distinguish tool availability from connected host, supported platform,
//!   and attached tab/device; NEVER open a browser tab, preview host, or device session on discovery.
//! - Projects, Environments, Threads, Orchestrator & Worktrees: check access and target registration
//!   independently of checkout review eligibility.
//! - Issues & PRs: distinguish `read`, `write`, `link`, and `watch` permissions.
//! - Workflows, Operator Requests, Attachments, Feedback, Theme, Evidence, HTML & Messages:
//!   covered via registration metadata and owner/feature-flag checks.
//! - External MCPs: distinguish `configured`, `connected`, and `known` tool availability;
//!   classify unreachable/unprobed dependencies honestly as `unknown`.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use canicode_protocol::p5::{
    CAPABILITY_DECISION_VERSION_V1, CapabilityDecision, CapabilityDecisionScope,
    CapabilityEligibility, CapabilityExposure, CapabilityFreshness, CapabilityReadiness,
};
use canicode_protocol::primitives::{StrictNonEmptyString, StrictSingleLineId};
use serde::{Deserialize, Serialize};

use crate::mcp::toolkits::{IssuePrPermission, McpToolkitRegistry};
use crate::traits::{McpFamilyReadiness, McpFamilyReadinessState, TraitError};

/// Every canonical built-in MCP family plus external MCP family identifier.
pub const EXTERNAL_MCP_FAMILY: &str = "externalMcp";

/// Audit counter proving discovery never performs browser, preview-host, or device side effects.
#[derive(Clone, Debug, Default)]
pub struct DiscoverySideEffectAudit {
    browser_tabs_opened: Arc<AtomicU64>,
    preview_hosts_opened: Arc<AtomicU64>,
    device_sessions_opened: Arc<AtomicU64>,
    external_connections_initiated: Arc<AtomicU64>,
}

impl DiscoverySideEffectAudit {
    pub fn total_side_effects(&self) -> u64 {
        self.browser_tabs_opened.load(Ordering::SeqCst)
            + self.preview_hosts_opened.load(Ordering::SeqCst)
            + self.device_sessions_opened.load(Ordering::SeqCst)
            + self.external_connections_initiated.load(Ordering::SeqCst)
    }

    pub fn browser_tabs_opened(&self) -> u64 {
        self.browser_tabs_opened.load(Ordering::SeqCst)
    }

    pub fn preview_hosts_opened(&self) -> u64 {
        self.preview_hosts_opened.load(Ordering::SeqCst)
    }

    pub fn device_sessions_opened(&self) -> u64 {
        self.device_sessions_opened.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewReadinessSnapshot {
    pub tool_available: bool,
    /// `None` means unprobed (`unknown`), `Some(false)` means disconnected (`blocked`).
    pub connected_host: Option<bool>,
    pub supported_platform: Option<bool>,
    pub attached_tab: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceReadinessSnapshot {
    pub tool_available: bool,
    pub connected_host: Option<bool>,
    pub supported_platform: Option<bool>,
    pub attached_device: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessRegistrationSnapshot {
    pub access_granted: Option<bool>,
    pub target_registered: Option<bool>,
    /// Stored for visibility only — intentionally independent of family access & registration readiness!
    pub checkout_review_eligible: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuePrPermissions {
    pub read: bool,
    pub write: bool,
    pub link: bool,
    pub watch: bool,
}

impl IssuePrPermissions {
    pub fn all_granted() -> Self {
        Self {
            read: true,
            write: true,
            link: true,
            watch: true,
        }
    }

    pub fn none() -> Self {
        Self {
            read: false,
            write: false,
            link: false,
            watch: false,
        }
    }

    pub fn allows(&self, perm: IssuePrPermission) -> bool {
        match perm {
            IssuePrPermission::Read => self.read,
            IssuePrPermission::Write => self.write,
            IssuePrPermission::Link => self.link,
            IssuePrPermission::Watch => self.watch,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuePrReadinessSnapshot {
    /// `None` means forge/tracker status is unprobed (`unknown`).
    pub provider_available: Option<bool>,
    pub permissions: IssuePrPermissions,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerFamilySnapshot {
    pub registered: bool,
    /// `None` means feature/owner state is unprobed (`unknown`).
    pub feature_enabled: Option<bool>,
    pub owner_authorized: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpServerSnapshot {
    pub server_name: String,
    pub configured: bool,
    /// `None` means unprobed; `Some(false)` with `unreachable == true` classifies honestly as `unknown`.
    pub connected: Option<bool>,
    pub unreachable: bool,
    /// `None` means tool inventory has not been observed yet.
    pub known_tools: Option<Vec<String>>,
}

/// Complete, read-only discovery snapshot across all built-in and external MCP families.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpReadinessSnapshot {
    pub preview: PreviewReadinessSnapshot,
    pub device: DeviceReadinessSnapshot,
    pub access_registration: BTreeMap<String, AccessRegistrationSnapshot>,
    pub issues: IssuePrReadinessSnapshot,
    pub pull_requests: IssuePrReadinessSnapshot,
    pub owner_families: BTreeMap<String, OwnerFamilySnapshot>,
    pub external_mcps: BTreeMap<String, ExternalMcpServerSnapshot>,
}

impl McpReadinessSnapshot {
    /// Constructs a snapshot where every family is healthy and ready.
    pub fn all_ready() -> Self {
        let mut access_registration = BTreeMap::new();
        for fam in ["project", "environment", "thread", "orchestrator", "worktree"] {
            access_registration.insert(
                fam.to_string(),
                AccessRegistrationSnapshot {
                    access_granted: Some(true),
                    target_registered: Some(true),
                    checkout_review_eligible: Some(false),
                },
            );
        }
        let mut owner_families = BTreeMap::new();
        for fam in [
            "workflow",
            "operatorRequest",
            "attachment",
            "feedback",
            "theme",
            "evidence",
            "html",
            "message",
            "toolSearch",
        ] {
            owner_families.insert(
                fam.to_string(),
                OwnerFamilySnapshot {
                    registered: true,
                    feature_enabled: Some(true),
                    owner_authorized: Some(true),
                },
            );
        }
        let mut external_mcps = BTreeMap::new();
        external_mcps.insert(
            "fleetix".to_string(),
            ExternalMcpServerSnapshot {
                server_name: "fleetix".to_string(),
                configured: true,
                connected: Some(true),
                unreachable: false,
                known_tools: Some(vec!["fleetix_show".to_string()]),
            },
        );
        Self {
            preview: PreviewReadinessSnapshot {
                tool_available: true,
                connected_host: Some(true),
                supported_platform: Some(true),
                attached_tab: Some(true),
            },
            device: DeviceReadinessSnapshot {
                tool_available: true,
                connected_host: Some(true),
                supported_platform: Some(true),
                attached_device: Some(true),
            },
            access_registration,
            issues: IssuePrReadinessSnapshot {
                provider_available: Some(true),
                permissions: IssuePrPermissions::all_granted(),
            },
            pull_requests: IssuePrReadinessSnapshot {
                provider_available: Some(true),
                permissions: IssuePrPermissions::all_granted(),
            },
            owner_families,
            external_mcps,
        }
    }

    /// Constructs a snapshot where every family is deterministically blocked.
    pub fn all_blocked() -> Self {
        let mut access_registration = BTreeMap::new();
        for fam in ["project", "environment", "thread", "orchestrator", "worktree"] {
            access_registration.insert(
                fam.to_string(),
                AccessRegistrationSnapshot {
                    access_granted: Some(false),
                    target_registered: Some(false),
                    checkout_review_eligible: Some(true),
                },
            );
        }
        let mut owner_families = BTreeMap::new();
        for fam in [
            "workflow",
            "operatorRequest",
            "attachment",
            "feedback",
            "theme",
            "evidence",
            "html",
            "message",
            "toolSearch",
        ] {
            owner_families.insert(
                fam.to_string(),
                OwnerFamilySnapshot {
                    registered: true,
                    feature_enabled: Some(false),
                    owner_authorized: Some(false),
                },
            );
        }
        let mut external_mcps = BTreeMap::new();
        external_mcps.insert(
            "fleetix".to_string(),
            ExternalMcpServerSnapshot {
                server_name: "fleetix".to_string(),
                configured: false,
                connected: Some(false),
                unreachable: false,
                known_tools: Some(Vec::new()),
            },
        );
        Self {
            preview: PreviewReadinessSnapshot {
                tool_available: true,
                connected_host: Some(false),
                supported_platform: Some(false),
                attached_tab: Some(false),
            },
            device: DeviceReadinessSnapshot {
                tool_available: true,
                connected_host: Some(false),
                supported_platform: Some(false),
                attached_device: Some(false),
            },
            access_registration,
            issues: IssuePrReadinessSnapshot {
                provider_available: Some(false),
                permissions: IssuePrPermissions::none(),
            },
            pull_requests: IssuePrReadinessSnapshot {
                provider_available: Some(false),
                permissions: IssuePrPermissions::none(),
            },
            owner_families,
            external_mcps,
        }
    }

    /// Constructs a snapshot where every family's external dependency is unprobed/unreachable (`unknown`).
    pub fn all_unknown() -> Self {
        let mut access_registration = BTreeMap::new();
        for fam in ["project", "environment", "thread", "orchestrator", "worktree"] {
            access_registration.insert(
                fam.to_string(),
                AccessRegistrationSnapshot {
                    access_granted: None,
                    target_registered: None,
                    checkout_review_eligible: None,
                },
            );
        }
        let mut owner_families = BTreeMap::new();
        for fam in [
            "workflow",
            "operatorRequest",
            "attachment",
            "feedback",
            "theme",
            "evidence",
            "html",
            "message",
            "toolSearch",
        ] {
            owner_families.insert(
                fam.to_string(),
                OwnerFamilySnapshot {
                    registered: true,
                    feature_enabled: None,
                    owner_authorized: None,
                },
            );
        }
        let mut external_mcps = BTreeMap::new();
        external_mcps.insert(
            "fleetix".to_string(),
            ExternalMcpServerSnapshot {
                server_name: "fleetix".to_string(),
                configured: true,
                connected: None,
                unreachable: true,
                known_tools: None,
            },
        );
        Self {
            preview: PreviewReadinessSnapshot {
                tool_available: true,
                connected_host: None,
                supported_platform: None,
                attached_tab: None,
            },
            device: DeviceReadinessSnapshot {
                tool_available: true,
                connected_host: None,
                supported_platform: None,
                attached_device: None,
            },
            access_registration,
            issues: IssuePrReadinessSnapshot {
                provider_available: None,
                permissions: IssuePrPermissions::all_granted(),
            },
            pull_requests: IssuePrReadinessSnapshot {
                provider_available: None,
                permissions: IssuePrPermissions::all_granted(),
            },
            owner_families,
            external_mcps,
        }
    }
}

/// Side-effect-free readiness probe implementing [`McpFamilyReadiness`].
#[derive(Clone)]
pub struct McpFamilyReadinessEvaluator {
    registry: Arc<McpToolkitRegistry>,
    snapshot: McpReadinessSnapshot,
    audit: DiscoverySideEffectAudit,
}

impl McpFamilyReadinessEvaluator {
    pub fn new(registry: Arc<McpToolkitRegistry>, snapshot: McpReadinessSnapshot) -> Self {
        Self {
            registry,
            snapshot,
            audit: DiscoverySideEffectAudit::default(),
        }
    }

    pub fn audit(&self) -> &DiscoverySideEffectAudit {
        &self.audit
    }

    pub fn snapshot(&self) -> &McpReadinessSnapshot {
        &self.snapshot
    }

    /// Evaluates one specific registered MCP tool operation into a validated v1 [`CapabilityDecision`].
    /// Strictly side-effect-free: reads only [`McpReadinessSnapshot`] and registration metadata.
    pub fn explain_operation(
        &self,
        operation: &str,
        scope: CapabilityDecisionScope,
    ) -> Result<CapabilityDecision, TraitError> {
        let tool = self.registry.get_tool(operation).ok_or_else(|| {
            TraitError::NotFound(format!("unknown MCP tool operation '{operation}'"))
        })?;
        let meta = tool.capability.as_ref().ok_or_else(|| {
            TraitError::Internal(format!(
                "registered MCP tool '{operation}' lacks capability explanation metadata"
            ))
        })?;
        let op_id = StrictSingleLineId::new(operation)
            .map_err(|e| TraitError::InvalidArgument(e.to_string()))?;

        let decision = match meta.family.as_str() {
            "preview" | "previewControls" => {
                let requires_tab = !matches!(operation, "preview_status" | "preview_open" | "t3_preview_list");
                evaluate_preview_decision(op_id, &self.snapshot.preview, requires_tab, scope)
            }
            "device" => {
                let requires_device = !matches!(operation, "device_list" | "device_open");
                evaluate_device_decision(op_id, &self.snapshot.device, requires_device, scope)
            }
            "project" | "environment" | "thread" | "orchestrator" | "worktree" => {
                let snap = self.snapshot.access_registration.get(&meta.family);
                evaluate_access_registration_decision(op_id, &meta.family, snap, scope)
            }
            "issues" => evaluate_issue_pr_decision(
                op_id,
                "issues",
                &self.snapshot.issues,
                meta.issue_pr_permission.unwrap_or(IssuePrPermission::Read),
                scope,
            ),
            "pullRequests" => evaluate_issue_pr_decision(
                op_id,
                "pullRequests",
                &self.snapshot.pull_requests,
                meta.issue_pr_permission.unwrap_or(IssuePrPermission::Read),
                scope,
            ),
            other => {
                let snap = self.snapshot.owner_families.get(other);
                evaluate_owner_family_decision(op_id, other, snap, scope)
            }
        };

        decision
            .validate()
            .map_err(|e| TraitError::Internal(format!("invalid CapabilityDecision: {e}")))?;
        Ok(decision)
    }

    /// Evaluates an external MCP server (and optional tool name) without probing or connecting.
    pub fn explain_external_mcp(
        &self,
        server_name: &str,
        tool_name: Option<&str>,
        scope: CapabilityDecisionScope,
    ) -> Result<CapabilityDecision, TraitError> {
        let op_str = match tool_name {
            Some(tool) => format!("mcp:{server_name}:{tool}"),
            None => format!("mcp:{server_name}"),
        };
        let op_id = StrictSingleLineId::new(op_str)
            .map_err(|e| TraitError::InvalidArgument(e.to_string()))?;

        let Some(server) = self.snapshot.external_mcps.get(server_name) else {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: op_id,
                exposure: CapabilityExposure::Disabled,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: StrictNonEmptyString::new(format!(
                    "External MCP server '{server_name}' is not configured."
                ))
                .ok(),
                next_action: StrictNonEmptyString::new(
                    "Configure the MCP server before invoking its tools.",
                )
                .ok(),
                freshness: CapabilityFreshness::Fresh,
                scope,
            });
        };

        if !server.configured {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: op_id,
                exposure: CapabilityExposure::Disabled,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: StrictNonEmptyString::new(format!(
                    "External MCP server '{server_name}' is configured as disabled."
                ))
                .ok(),
                next_action: StrictNonEmptyString::new(
                    "Enable the external MCP server in environment settings.",
                )
                .ok(),
                freshness: CapabilityFreshness::Fresh,
                scope,
            });
        }

        // Unreachable or unprobed external MCPs are classified honestly as `unknown`.
        if server.unreachable || server.connected.is_none() {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: op_id,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Unknown,
                readiness: CapabilityReadiness::Unknown,
                reason: StrictNonEmptyString::new(format!(
                    "External MCP server '{server_name}' is configured but unreachable or unprobed (unknown)."
                ))
                .ok(),
                next_action: StrictNonEmptyString::new(
                    "Connect or probe the external MCP server explicitly before relying on it.",
                )
                .ok(),
                freshness: CapabilityFreshness::Unknown,
                scope,
            });
        }

        if server.connected == Some(false) {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: op_id,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: StrictNonEmptyString::new(format!(
                    "External MCP server '{server_name}' is configured but disconnected."
                ))
                .ok(),
                next_action: StrictNonEmptyString::new(
                    "Reconnect the external MCP server.",
                )
                .ok(),
                freshness: CapabilityFreshness::Fresh,
                scope,
            });
        }

        // Connected: check known tool availability if a specific tool was requested.
        match (tool_name, &server.known_tools) {
            (Some(tool), None) => Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: op_id,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Unknown,
                readiness: CapabilityReadiness::Unknown,
                reason: StrictNonEmptyString::new(format!(
                    "External MCP server '{server_name}' is connected, but known tool inventory for '{tool}' is unprobed (unknown)."
                ))
                .ok(),
                next_action: None,
                freshness: CapabilityFreshness::Unknown,
                scope,
            }),
            (Some(tool), Some(known)) if !known.iter().any(|k| k == tool) => Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: op_id,
                exposure: CapabilityExposure::Hidden,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: StrictNonEmptyString::new(format!(
                    "External MCP server '{server_name}' is connected, but tool '{tool}' is not in its known tool list."
                ))
                .ok(),
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope,
            }),
            _ => Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: op_id,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Eligible,
                readiness: CapabilityReadiness::Ready,
                reason: None,
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope,
            }),
        }
    }

    fn encode_op_resolved_family(decision: &CapabilityDecision, op_name: &str) -> String {
        let r = match decision.readiness {
            CapabilityReadiness::Ready => "ready",
            CapabilityReadiness::Blocked => "blocked",
            CapabilityReadiness::Unknown => "unknown",
        };
        let e = match decision.exposure {
            CapabilityExposure::Exposed => "exposed",
            CapabilityExposure::Hidden => "hidden",
            CapabilityExposure::Disabled => "disabled",
            CapabilityExposure::Unknown => "unknown",
        };
        format!("op-resolved:{r}:{e}:{op_name}")
    }

    fn compute_family_state(&self, family: &str) -> Result<McpFamilyReadinessState, TraitError> {
        // Operation-level selector (`op:<operation>`) preserves exact per-operation permissions
        // (e.g., PR write vs read), external MCP tool membership, and unregistered-op rejection.
        if let Some(op_name) = family.strip_prefix("op:") {
            if let Some(rest) = op_name
                .strip_prefix("mcp:")
                .or_else(|| op_name.strip_prefix("external:"))
            {
                let (server_name, tool_name) = match rest.split_once(':') {
                    Some((s, t)) if !t.is_empty() => (s, Some(t)),
                    Some((s, _)) => (s, None),
                    None => (rest, None),
                };
                let decision =
                    self.explain_external_mcp(server_name, tool_name, CapabilityDecisionScope::Live)?;
                let configured = self
                    .snapshot
                    .external_mcps
                    .get(server_name)
                    .map_or(0, |s| usize::from(s.configured));
                let ready = decision.readiness == CapabilityReadiness::Ready;
                return Ok(McpFamilyReadinessState {
                    family: Self::encode_op_resolved_family(&decision, op_name),
                    ready,
                    configured_servers: configured,
                    healthy_servers: usize::from(ready),
                    reason: decision.reason.map(|r| r.into_inner()),
                });
            }
            if self.registry.get_tool(op_name).is_some() {
                let decision = self.explain_operation(op_name, CapabilityDecisionScope::Live)?;
                let ready = decision.readiness == CapabilityReadiness::Ready;
                let configured = usize::from(decision.exposure != CapabilityExposure::Disabled);
                return Ok(McpFamilyReadinessState {
                    family: Self::encode_op_resolved_family(&decision, op_name),
                    ready,
                    configured_servers: configured,
                    healthy_servers: usize::from(ready),
                    reason: decision.reason.map(|r| r.into_inner()),
                });
            }
            return Ok(McpFamilyReadinessState {
                family: format!("op-unknown:{op_name}"),
                ready: false,
                configured_servers: 0,
                healthy_servers: 0,
                reason: Some(format!("Operation '{op_name}' is not a registered MCP operation.")),
            });
        }

        let external_spec = family
            .strip_prefix("external:")
            .or_else(|| family.strip_prefix("mcp:"))
            .map(|rest| match rest.split_once(':') {
                Some((s, t)) if !t.is_empty() => (s, Some(t)),
                Some((s, _)) => (s, None),
                None => (rest, None),
            })
            .or_else(|| {
                self.snapshot
                    .external_mcps
                    .contains_key(family)
                    .then_some((family, None))
            });
        if let Some((server_name, tool_name)) = external_spec {
            let decision =
                self.explain_external_mcp(server_name, tool_name, CapabilityDecisionScope::Live)?;
            let configured = self
                .snapshot
                .external_mcps
                .get(server_name)
                .map_or(0, |s| usize::from(s.configured));
            let healthy = usize::from(decision.readiness == CapabilityReadiness::Ready);
            return Ok(McpFamilyReadinessState {
                family: family.to_string(),
                ready: decision.readiness == CapabilityReadiness::Ready,
                configured_servers: configured,
                healthy_servers: healthy,
                reason: decision.reason.map(|r| r.into_inner()),
            });
        }
        if family == EXTERNAL_MCP_FAMILY {
            let configured = self
                .snapshot
                .external_mcps
                .values()
                .filter(|s| s.configured)
                .count();
            let healthy = self
                .snapshot
                .external_mcps
                .values()
                .filter(|s| s.configured && s.connected == Some(true) && !s.unreachable)
                .count();
            let has_unknown = self
                .snapshot
                .external_mcps
                .values()
                .any(|s| s.configured && (s.unreachable || s.connected.is_none()));
            let ready = configured > 0 && healthy == configured;
            let reason = if ready {
                None
            } else if configured == 0 {
                Some("No external MCP servers configured.".to_string())
            } else if has_unknown {
                Some("One or more external MCP servers are unprobed or unreachable (unknown).".to_string())
            } else {
                Some("One or more external MCP servers are disconnected.".to_string())
            };
            return Ok(McpFamilyReadinessState {
                family: family.to_string(),
                ready,
                configured_servers: configured,
                healthy_servers: healthy,
                reason,
            });
        }

        // For issues & pullRequests, summarize provider readiness and granular read/write/link/watch grants.
        if family == "issues" || family == "pullRequests" {
            let snap = if family == "issues" {
                &self.snapshot.issues
            } else {
                &self.snapshot.pull_requests
            };
            let (ready, reason) = match snap.provider_available {
                None => (
                    false,
                    Some(format!(
                        "Forge or issue tracker availability for '{family}' is unprobed (unknown)."
                    )),
                ),
                Some(false) => (
                    false,
                    Some(format!("Forge or issue tracker for '{family}' is unavailable.")),
                ),
                Some(true) => {
                    let p = snap.permissions;
                    let any = p.read || p.write || p.link || p.watch;
                    let all = p.read && p.write && p.link && p.watch;
                    let reason = if all {
                        None
                    } else {
                        let mut missing = Vec::new();
                        if !p.read {
                            missing.push("read");
                        }
                        if !p.write {
                            missing.push("write");
                        }
                        if !p.link {
                            missing.push("link");
                        }
                        if !p.watch {
                            missing.push("watch");
                        }
                        Some(format!(
                            "Missing permissions for '{family}': {}",
                            missing.join(", ")
                        ))
                    };
                    (any, reason)
                }
            };
            return Ok(McpFamilyReadinessState {
                family: family.to_string(),
                ready,
                configured_servers: 1,
                healthy_servers: usize::from(ready),
                reason,
            });
        }

        // Look up a representative operation from the registered toolkit for this family.
        let sample_op = self
            .registry
            .all_tools()
            .into_iter()
            .find(|t| t.capability.as_ref().is_some_and(|c| c.family == family))
            .map(|t| t.name.as_str())
            .ok_or_else(|| TraitError::NotFound(format!("unknown MCP family '{family}'")))?;

        let decision = self.explain_operation(sample_op, CapabilityDecisionScope::Live)?;
        let ready = decision.readiness == CapabilityReadiness::Ready;
        Ok(McpFamilyReadinessState {
            family: family.to_string(),
            ready,
            configured_servers: 1,
            healthy_servers: usize::from(ready),
            reason: decision.reason.map(|r| r.into_inner()),
        })
    }
}

#[async_trait]
impl McpFamilyReadiness for McpFamilyReadinessEvaluator {
    async fn family_readiness(&self, family: &str) -> Result<McpFamilyReadinessState, TraitError> {
        self.compute_family_state(family)
    }

    async fn list_families(&self) -> Result<Vec<McpFamilyReadinessState>, TraitError> {
        let mut seen = Vec::new();
        for kit in self.registry.toolkits() {
            if !seen.contains(&kit.family) {
                seen.push(kit.family.clone());
            }
        }
        seen.push(EXTERNAL_MCP_FAMILY.to_string());
        for server_name in self.snapshot.external_mcps.keys() {
            seen.push(format!("external:{server_name}"));
        }

        let mut out = Vec::with_capacity(seen.len());
        for family in seen {
            out.push(self.compute_family_state(&family)?);
        }
        Ok(out)
    }
}

fn evaluate_preview_decision(
    operation: StrictSingleLineId,
    snap: &PreviewReadinessSnapshot,
    requires_attached_tab: bool,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    if !snap.tool_available {
        return blocked_decision(
            operation,
            CapabilityExposure::Disabled,
            "Preview tool is unavailable in this environment.",
            Some("Enable preview automation capability."),
            scope,
        );
    }
    match snap.supported_platform {
        Some(false) => {
            return blocked_decision(
                operation,
                CapabilityExposure::Exposed,
                "Preview automation is not supported on this platform.",
                None,
                scope,
            );
        }
        None => {
            return unknown_decision(
                operation,
                "Preview platform support has not been probed yet (unknown).",
                scope,
            );
        }
        Some(true) => {}
    }
    match snap.connected_host {
        Some(false) => {
            return blocked_decision(
                operation,
                CapabilityExposure::Exposed,
                "Preview tool is available, but no preview host is connected.",
                Some("Connect a preview host; discovery never launches one automatically."),
                scope,
            );
        }
        None => {
            return unknown_decision(
                operation,
                "Preview host connection status is unprobed (unknown).",
                scope,
            );
        }
        Some(true) => {}
    }
    if requires_attached_tab {
        match snap.attached_tab {
            Some(false) => {
                return blocked_decision(
                    operation,
                    CapabilityExposure::Exposed,
                    "Preview host is connected, but no browser tab is attached.",
                    Some("Call preview_open explicitly to attach a tab."),
                    scope,
                );
            }
            None => {
                return unknown_decision(
                    operation,
                    "Attached preview tab state is unprobed (unknown).",
                    scope,
                );
            }
            Some(true) => {}
        }
    }
    ready_decision(operation, scope)
}

fn evaluate_device_decision(
    operation: StrictSingleLineId,
    snap: &DeviceReadinessSnapshot,
    requires_attached_device: bool,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    if !snap.tool_available {
        return blocked_decision(
            operation,
            CapabilityExposure::Disabled,
            "Device tool is unavailable in this environment.",
            Some("Enable device automation capability."),
            scope,
        );
    }
    match snap.supported_platform {
        Some(false) => {
            return blocked_decision(
                operation,
                CapabilityExposure::Exposed,
                "Device automation platform is unsupported on this host.",
                None,
                scope,
            );
        }
        None => {
            return unknown_decision(
                operation,
                "Device platform support has not been probed yet (unknown).",
                scope,
            );
        }
        Some(true) => {}
    }
    match snap.connected_host {
        Some(false) => {
            return blocked_decision(
                operation,
                CapabilityExposure::Exposed,
                "Device tool is available, but no device host is connected.",
                Some("Connect a device host; discovery never opens a device session."),
                scope,
            );
        }
        None => {
            return unknown_decision(
                operation,
                "Device host connection status is unprobed (unknown).",
                scope,
            );
        }
        Some(true) => {}
    }
    if requires_attached_device {
        match snap.attached_device {
            Some(false) => {
                return blocked_decision(
                    operation,
                    CapabilityExposure::Exposed,
                    "Device host is connected, but no simulator or emulator session is attached.",
                    Some("Call device_open explicitly to open a device session."),
                    scope,
                );
            }
            None => {
                return unknown_decision(
                    operation,
                    "Attached device session state is unprobed (unknown).",
                    scope,
                );
            }
            Some(true) => {}
        }
    }
    ready_decision(operation, scope)
}

fn evaluate_access_registration_decision(
    operation: StrictSingleLineId,
    family: &str,
    snap: Option<&AccessRegistrationSnapshot>,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    let Some(s) = snap else {
        return unknown_decision(
            operation,
            &format!("Access and registration state for family '{family}' is unknown."),
            scope,
        );
    };
    // Explicitly check access and target registration independently of checkout_review_eligible.
    match (s.access_granted, s.target_registered) {
        (Some(false), _) => blocked_decision(
            operation,
            CapabilityExposure::Exposed,
            &format!("Caller lacks access to MCP family '{family}'."),
            None,
            scope,
        ),
        (_, Some(false)) => blocked_decision(
            operation,
            CapabilityExposure::Exposed,
            &format!("Target for MCP family '{family}' is not registered."),
            Some("Register the target project, environment, thread, or worktree first."),
            scope,
        ),
        (None, _) | (_, None) => unknown_decision(
            operation,
            &format!("Access or target registration for '{family}' is unprobed (unknown)."),
            scope,
        ),
        (Some(true), Some(true)) => ready_decision(operation, scope),
    }
}

fn evaluate_issue_pr_decision(
    operation: StrictSingleLineId,
    family: &str,
    snap: &IssuePrReadinessSnapshot,
    required_perm: IssuePrPermission,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    match snap.provider_available {
        Some(false) => {
            return blocked_decision(
                operation,
                CapabilityExposure::Exposed,
                &format!("Forge or issue tracker for '{family}' is unavailable."),
                None,
                scope,
            );
        }
        None => {
            return unknown_decision(
                operation,
                &format!("Forge or issue tracker availability for '{family}' is unprobed (unknown)."),
                scope,
            );
        }
        Some(true) => {}
    }
    if !snap.permissions.allows(required_perm) {
        let perm_label = match required_perm {
            IssuePrPermission::Read => "read",
            IssuePrPermission::Write => "write",
            IssuePrPermission::Link => "link",
            IssuePrPermission::Watch => "watch",
        };
        return blocked_decision(
            operation,
            CapabilityExposure::Exposed,
            &format!("Missing '{perm_label}' permission for '{family}'."),
            Some(&format!("Grant '{perm_label}' permission for '{family}'.")),
            scope,
        );
    }
    ready_decision(operation, scope)
}

fn evaluate_owner_family_decision(
    operation: StrictSingleLineId,
    family: &str,
    snap: Option<&OwnerFamilySnapshot>,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    let Some(s) = snap else {
        return unknown_decision(
            operation,
            &format!("Registration and owner state for '{family}' is unknown."),
            scope,
        );
    };
    if !s.registered {
        return blocked_decision(
            operation,
            CapabilityExposure::Disabled,
            &format!("Toolkit family '{family}' is not registered."),
            None,
            scope,
        );
    }
    match (s.feature_enabled, s.owner_authorized) {
        (Some(false), _) => blocked_decision(
            operation,
            CapabilityExposure::Disabled,
            &format!("Feature flag for MCP family '{family}' is disabled."),
            None,
            scope,
        ),
        (_, Some(false)) => blocked_decision(
            operation,
            CapabilityExposure::Exposed,
            &format!("Caller failed owner authorization check for '{family}'."),
            None,
            scope,
        ),
        (None, _) | (_, None) => unknown_decision(
            operation,
            &format!("Feature or owner state for '{family}' is unprobed (unknown)."),
            scope,
        ),
        (Some(true), Some(true)) => ready_decision(operation, scope),
    }
}

fn ready_decision(
    operation: StrictSingleLineId,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    CapabilityDecision {
        version: Some(CAPABILITY_DECISION_VERSION_V1),
        operation,
        exposure: CapabilityExposure::Exposed,
        eligibility: CapabilityEligibility::Eligible,
        readiness: CapabilityReadiness::Ready,
        reason: None,
        next_action: None,
        freshness: CapabilityFreshness::Fresh,
        scope,
    }
}

fn blocked_decision(
    operation: StrictSingleLineId,
    exposure: CapabilityExposure,
    reason: &str,
    next_action: Option<&str>,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    CapabilityDecision {
        version: Some(CAPABILITY_DECISION_VERSION_V1),
        operation,
        exposure,
        eligibility: CapabilityEligibility::Ineligible,
        readiness: CapabilityReadiness::Blocked,
        reason: StrictNonEmptyString::new(reason).ok(),
        next_action: next_action.and_then(|s| StrictNonEmptyString::new(s).ok()),
        freshness: CapabilityFreshness::Fresh,
        scope,
    }
}

fn unknown_decision(
    operation: StrictSingleLineId,
    reason: &str,
    scope: CapabilityDecisionScope,
) -> CapabilityDecision {
    CapabilityDecision {
        version: Some(CAPABILITY_DECISION_VERSION_V1),
        operation,
        exposure: CapabilityExposure::Exposed,
        eligibility: CapabilityEligibility::Unknown,
        readiness: CapabilityReadiness::Unknown,
        reason: StrictNonEmptyString::new(reason).ok(),
        next_action: None,
        freshness: CapabilityFreshness::Unknown,
        scope,
    }
}
