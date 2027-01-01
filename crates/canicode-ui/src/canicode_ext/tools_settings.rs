//! `ToolsSettingsPanel` capability & readiness projection.
//!
//! Guarantees:
//! - Groups visible tools strictly by readiness: `ready` | `blocked` | `unknown`.
//! - Clean bridge degradation: unversioned `CapabilityDecision` (absent `version`) always degrades to `unknown`.
//! - Surfaces safe `reason`, `next_action`, `freshness` (`fresh` | `stale` | `unknown`),
//!   and `scope` (`live` | `predicted`).
//! - Distinguishes native provider actions from MCP servers.
//! - NEVER reveals suppressed (`exposure == Hidden`) tools, host filesystem paths, or credentials.

use canicode_protocol::p5::capability::{
    CAPABILITY_DECISION_VERSION_V1, CapabilityDecision, CapabilityDecisionScope,
    CapabilityEligibility, CapabilityExposure, CapabilityFreshness, CapabilityReadiness,
};
use canicode_protocol::primitives::StrictSingleLineId;
use serde::{Deserialize, Serialize};

use crate::canicode_ext::i18n::{Locale, MessageKey, translate};

/// Sanitizes arbitrary status/reason strings before rendering so host filesystem paths,
/// `file://` URIs, and credential tokens can never leak into UI chrome.
pub fn sanitize_safe_ui_text(raw: &str) -> String {
    let mut sanitized_tokens = Vec::new();
    let mut redact_next = false;

    for token in raw.split_whitespace() {
        let cleaned = strip_enclosing_punct(token);
        let lower = cleaned.to_ascii_lowercase();
        if redact_next {
            if lower == "bearer" || lower == "basic" {
                sanitized_tokens.push(token.to_string());
                // Keep `redact_next = true` so the credential following `Authorization: Bearer` is redacted.
                continue;
            }
            sanitized_tokens.push("[redacted]".to_string());
            redact_next = false;
            continue;
        }
        if lower == "bearer" || lower == "basic" {
            sanitized_tokens.push(token.to_string());
            redact_next = true;
            continue;
        }
        if is_following_value_secret_label(&lower) {
            sanitized_tokens.push("[redacted]".to_string());
            redact_next = true;
            continue;
        }
        if looks_like_secret_or_credential(token) || looks_like_host_path(token) {
            sanitized_tokens.push("[redacted]".to_string());
            continue;
        }
        sanitized_tokens.push(token.to_string());
    }

    sanitized_tokens.join(" ")
}

fn is_following_value_secret_label(lower_cleaned: &str) -> bool {
    matches!(
        lower_cleaned,
        "authorization:"
            | "proxy-authorization:"
            | "x-api-key:"
            | "api-key:"
            | "x-auth-token:"
            | "cookie:"
            | "set-cookie:"
            | "token:"
            | "secret:"
            | "password:"
            | "passwd:"
            | "api_key:"
            | "apikey:"
            | "access_token:"
            | "refresh_token:"
    )
}

fn strip_enclosing_punct(token: &str) -> &str {
    token.trim_matches(|c: char| {
        matches!(
            c,
            '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | '<' | '>'
        )
    })
}

fn looks_like_host_path(token: &str) -> bool {
    let cleaned = strip_enclosing_punct(token);
    if cleaned.is_empty() {
        return false;
    }
    if looks_like_direct_host_path(cleaned) {
        return true;
    }
    // Handle `key=/home/...`, `cwd=C:\Users\...`, or `path:file:///etc/...`.
    if let Some((_, rhs)) = cleaned.split_once('=')
        && looks_like_direct_host_path(strip_enclosing_punct(rhs))
    {
        return true;
    }
    if let Some((lhs, rhs)) = cleaned.split_once(':')
        && !lhs.eq_ignore_ascii_case("http")
        && !lhs.eq_ignore_ascii_case("https")
        && !lhs.eq_ignore_ascii_case("mailto")
        && looks_like_direct_host_path(strip_enclosing_punct(rhs))
    {
        return true;
    }
    false
}

fn looks_like_direct_host_path(cleaned: &str) -> bool {
    if cleaned.is_empty() {
        return false;
    }
    let lower = cleaned.to_ascii_lowercase();
    if lower.starts_with("file://") {
        return true;
    }
    if cleaned.starts_with("~/") || cleaned.starts_with("\\\\") {
        return true;
    }
    // Windows drive paths like C:\Users\... or D:/work/...
    let bytes = cleaned.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return true;
    }
    // Unix host filesystem prefixes (explicitly allow safe API relative URLs like `/api/assets/...`).
    if cleaned.starts_with('/') && !cleaned.starts_with("/api/") && !cleaned.starts_with("/.well-known/") {
        let host_prefixes = [
            "/home/",
            "/users/",
            "/root/",
            "/data/",
            "/etc/",
            "/var/",
            "/tmp/",
            "/opt/",
            "/usr/",
            "/private/",
            "/nix/",
            "/mnt/",
            "/srv/",
            "/run/",
            "/proc/",
            "/sys/",
        ];
        if host_prefixes.iter().any(|prefix| lower.starts_with(prefix)) {
            return true;
        }
        // Any multi-segment absolute path with >= 2 slashes outside known web routes.
        if cleaned.matches('/').count() >= 2 {
            return true;
        }
    }
    false
}

fn looks_like_secret_or_credential(token: &str) -> bool {
    let cleaned = strip_enclosing_punct(token);
    let lower = cleaned.to_ascii_lowercase();

    // Known provider / VCS / SaaS secret prefixes.
    let prefixes = [
        "sk-",
        "sk_",
        "pk_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "akia",
        "eyj",
    ];
    if prefixes.iter().any(|p| lower.starts_with(p)) && cleaned.len() >= 12 {
        return true;
    }

    // Embedded URL credentials (`https://user:pass@host`).
    if lower.contains("://") && lower.contains('@') {
        if let Some((_, rest)) = lower.split_once("://")
            && let Some((authority, _)) = rest.split_once('/')
                .or(Some((rest, "")))
            && authority.contains('@')
        {
            return true;
        }
    }

    // Key-value secret assignments (`token=...`, `api_key=...`, `password=...`, `secret=...`)
    // or embedded secrets on the RHS (`key=sk-...`).
    let secret_keys = [
        "password=",
        "passwd=",
        "secret=",
        "token=",
        "api_key=",
        "apikey=",
        "access_token=",
        "refresh_token=",
        "authorization=",
        "authorization:",
        "proxy-authorization:",
        "x-api-key:",
        "x-api-key=",
        "x-auth-token:",
        "x-auth-token=",
        "cookie:",
        "set-cookie:",
    ];
    if secret_keys.iter().any(|k| lower.starts_with(k)) {
        return true;
    }
    if let Some((_, rhs)) = cleaned.split_once('=')
        && !rhs.is_empty()
        && looks_like_secret_or_credential(rhs)
    {
        return true;
    }

    false
}

/// Distinguishes native provider actions from configured/discovered MCP servers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToolSurfaceKind {
    NativeProviderAction {
        provider_label: String,
    },
    McpServer {
        transport_kind: String,
        agent_sources: Vec<String>,
    },
}

/// Input entry supplied to [`ToolsSettingsPanelModel::build`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolCapabilityEntry {
    pub id: String,
    pub display_name: String,
    pub surface: ToolSurfaceKind,
    pub decision: CapabilityDecision,
}

/// Single rendered row in `ToolsSettingsPanel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCapabilityRow {
    pub id: String,
    pub display_name: String,
    pub operation: String,
    pub surface: ToolSurfaceKind,
    pub readiness: CapabilityReadiness,
    pub freshness: CapabilityFreshness,
    pub scope: CapabilityDecisionScope,
    pub readiness_label: String,
    pub freshness_label: String,
    pub scope_label: String,
    pub safe_reason: Option<String>,
    pub safe_next_action: Option<String>,
    pub is_live: bool,
}

/// Readiness-grouped section (`Ready` | `Blocked` | `Unknown`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolReadinessGroups {
    pub ready: Vec<ToolCapabilityRow>,
    pub blocked: Vec<ToolCapabilityRow>,
    pub unknown: Vec<ToolCapabilityRow>,
}

impl ToolReadinessGroups {
    pub fn total_visible(&self) -> usize {
        self.ready.len() + self.blocked.len() + self.unknown.len()
    }
}

/// Full view model for Settings → Tools.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsSettingsPanelModel {
    pub title: String,
    pub native_section_title: String,
    pub mcp_section_title: String,
    pub ready_group_label: String,
    pub blocked_group_label: String,
    pub unknown_group_label: String,
    /// All visible rows grouped by readiness (`ready` | `blocked` | `unknown`).
    pub groups: ToolReadinessGroups,
    /// Native provider actions kept distinct from MCP servers.
    pub native_provider_actions: ToolReadinessGroups,
    /// MCP servers kept distinct from native provider actions.
    pub mcp_servers: ToolReadinessGroups,
}

/// Builds a fail-closed unversioned `CapabilityDecision` (`readiness = Unknown`) for bridge servers.
pub fn degraded_unknown_capability_decision(operation: &str) -> Result<CapabilityDecision, &'static str> {
    let op = StrictSingleLineId::new(operation).map_err(|_| "invalid capability operation id")?;
    Ok(CapabilityDecision {
        version: None,
        operation: op,
        exposure: CapabilityExposure::Unknown,
        eligibility: CapabilityEligibility::Unknown,
        readiness: CapabilityReadiness::Unknown,
        reason: None,
        next_action: None,
        freshness: CapabilityFreshness::Unknown,
        scope: CapabilityDecisionScope::Predicted,
    })
}

/// Computes effective fail-closed readiness:
/// - Absent/unsupported `version` ALWAYS degrades to `Unknown`.
/// - `Ready` requires `version == Some(1)`, `Exposed`, `Eligible`, `Fresh`.
fn effective_readiness(decision: &CapabilityDecision) -> CapabilityReadiness {
    if decision.version != Some(CAPABILITY_DECISION_VERSION_V1) {
        return CapabilityReadiness::Unknown;
    }
    match decision.readiness {
        CapabilityReadiness::Ready if decision.is_ready() => CapabilityReadiness::Ready,
        CapabilityReadiness::Ready => CapabilityReadiness::Unknown,
        CapabilityReadiness::Blocked => CapabilityReadiness::Blocked,
        CapabilityReadiness::Unknown => CapabilityReadiness::Unknown,
    }
}

fn sanitize_surface(surface: &ToolSurfaceKind) -> ToolSurfaceKind {
    match surface {
        ToolSurfaceKind::NativeProviderAction { provider_label } => {
            ToolSurfaceKind::NativeProviderAction {
                provider_label: sanitize_safe_ui_text(provider_label),
            }
        }
        ToolSurfaceKind::McpServer {
            transport_kind,
            agent_sources,
        } => ToolSurfaceKind::McpServer {
            transport_kind: sanitize_safe_ui_text(transport_kind),
            agent_sources: agent_sources
                .iter()
                .map(|s| sanitize_safe_ui_text(s))
                .collect(),
        },
    }
}

impl ToolsSettingsPanelModel {
    /// Builds the `ToolsSettingsPanel` view model.
    ///
    /// Suppressed tools (`exposure == CapabilityExposure::Hidden`) are strictly omitted and
    /// never counted or rendered.
    pub fn build(entries: &[ToolCapabilityEntry], locale: Locale) -> Self {
        let mut groups = ToolReadinessGroups::default();
        let mut native_provider_actions = ToolReadinessGroups::default();
        let mut mcp_servers = ToolReadinessGroups::default();

        for entry in entries {
            // Never reveal suppressed/hidden tools.
            if entry.decision.exposure == CapabilityExposure::Hidden {
                continue;
            }

            let readiness = effective_readiness(&entry.decision);
            let freshness = if entry.decision.version == Some(CAPABILITY_DECISION_VERSION_V1) {
                entry.decision.freshness
            } else {
                CapabilityFreshness::Unknown
            };
            let scope = entry.decision.scope;

            let readiness_label = match readiness {
                CapabilityReadiness::Ready => translate(locale, MessageKey::ToolsReadyGroup),
                CapabilityReadiness::Blocked => translate(locale, MessageKey::ToolsBlockedGroup),
                CapabilityReadiness::Unknown => translate(locale, MessageKey::ToolsUnknownGroup),
            }
            .to_string();

            let freshness_label = match freshness {
                CapabilityFreshness::Fresh => translate(locale, MessageKey::FreshnessFresh),
                CapabilityFreshness::Stale => translate(locale, MessageKey::FreshnessStale),
                CapabilityFreshness::Unknown => translate(locale, MessageKey::FreshnessUnknown),
            }
            .to_string();

            let scope_label = match scope {
                CapabilityDecisionScope::Live => translate(locale, MessageKey::ScopeLive),
                CapabilityDecisionScope::Predicted => translate(locale, MessageKey::ScopePredicted),
            }
            .to_string();

            let row = ToolCapabilityRow {
                id: sanitize_safe_ui_text(&entry.id),
                display_name: sanitize_safe_ui_text(&entry.display_name),
                operation: entry.decision.operation.as_str().to_string(),
                surface: sanitize_surface(&entry.surface),
                readiness,
                freshness,
                scope,
                readiness_label,
                freshness_label,
                scope_label,
                safe_reason: entry
                    .decision
                    .reason
                    .as_ref()
                    .map(|r| sanitize_safe_ui_text(r.as_str())),
                safe_next_action: entry
                    .decision
                    .next_action
                    .as_ref()
                    .map(|a| sanitize_safe_ui_text(a.as_str())),
                is_live: scope == CapabilityDecisionScope::Live,
            };

            let target_section = match row.surface {
                ToolSurfaceKind::NativeProviderAction { .. } => &mut native_provider_actions,
                ToolSurfaceKind::McpServer { .. } => &mut mcp_servers,
            };

            match readiness {
                CapabilityReadiness::Ready => {
                    groups.ready.push(row.clone());
                    target_section.ready.push(row);
                }
                CapabilityReadiness::Blocked => {
                    groups.blocked.push(row.clone());
                    target_section.blocked.push(row);
                }
                CapabilityReadiness::Unknown => {
                    groups.unknown.push(row.clone());
                    target_section.unknown.push(row);
                }
            }
        }

        Self {
            title: translate(locale, MessageKey::ToolsTabTitle).to_string(),
            native_section_title: translate(locale, MessageKey::NativeProviderActionsSection)
                .to_string(),
            mcp_section_title: translate(locale, MessageKey::McpServersSection).to_string(),
            ready_group_label: translate(locale, MessageKey::ToolsReadyGroup).to_string(),
            blocked_group_label: translate(locale, MessageKey::ToolsBlockedGroup).to_string(),
            unknown_group_label: translate(locale, MessageKey::ToolsUnknownGroup).to_string(),
            groups,
            native_provider_actions,
            mcp_servers,
        }
    }
}

#[cfg(test)]
mod tests {
    use canicode_protocol::primitives::StrictNonEmptyString;

    use super::*;

    fn decision_v1(
        op: &str,
        exposure: CapabilityExposure,
        eligibility: CapabilityEligibility,
        readiness: CapabilityReadiness,
        freshness: CapabilityFreshness,
        scope: CapabilityDecisionScope,
        reason: Option<&str>,
        next_action: Option<&str>,
    ) -> CapabilityDecision {
        CapabilityDecision {
            version: Some(CAPABILITY_DECISION_VERSION_V1),
            operation: StrictSingleLineId::new(op).unwrap(),
            exposure,
            eligibility,
            readiness,
            reason: reason.map(|r| StrictNonEmptyString::new(r).unwrap()),
            next_action: next_action.map(|a| StrictNonEmptyString::new(a).unwrap()),
            freshness,
            scope,
        }
    }

    #[test]
    fn groups_ready_blocked_unknown_separates_native_vs_mcp_and_hides_suppressed_tools() {
        // Bridge payload without `version` deserializes as version=None, readiness=Unknown.
        let bridge_unknown: CapabilityDecision = serde_json::from_str(
            r#"{"operation":"mcp.legacy","exposure":"exposed","eligibility":"eligible","readiness":"ready","freshness":"fresh","scope":"predicted"}"#,
        )
        .expect("unversioned bridge decision degrades cleanly");
        assert_eq!(bridge_unknown.version, None);
        assert_eq!(bridge_unknown.readiness, CapabilityReadiness::Unknown);

        let entries = vec![
            ToolCapabilityEntry {
                id: "native-web-search".to_string(),
                display_name: "Web Search".to_string(),
                surface: ToolSurfaceKind::NativeProviderAction {
                    provider_label: "Codex".to_string(),
                },
                decision: decision_v1(
                    "provider.web_search",
                    CapabilityExposure::Exposed,
                    CapabilityEligibility::Eligible,
                    CapabilityReadiness::Ready,
                    CapabilityFreshness::Fresh,
                    CapabilityDecisionScope::Live,
                    None,
                    None,
                ),
            },
            ToolCapabilityEntry {
                id: "mcp-github".to_string(),
                display_name: "GitHub MCP".to_string(),
                surface: ToolSurfaceKind::McpServer {
                    transport_kind: "http".to_string(),
                    agent_sources: vec!["claude".to_string()],
                },
                decision: decision_v1(
                    "mcp.github",
                    CapabilityExposure::Exposed,
                    CapabilityEligibility::Ineligible,
                    CapabilityReadiness::Blocked,
                    CapabilityFreshness::Stale,
                    CapabilityDecisionScope::Predicted,
                    Some("Sign in required; failed reading /home/tester/.config/t3/token with Bearer sk-secret1234567890"),
                    Some("Run sign-in flow (never inspect /etc/shadow or C:\\Users\\tester\\keys.pem)"),
                ),
            },
            ToolCapabilityEntry {
                id: "mcp-legacy".to_string(),
                display_name: "Legacy Bridge Tool".to_string(),
                surface: ToolSurfaceKind::McpServer {
                    transport_kind: "stdio".to_string(),
                    agent_sources: vec![],
                },
                decision: bridge_unknown,
            },
            ToolCapabilityEntry {
                id: "suppressed-admin".to_string(),
                display_name: "Internal Admin Tool".to_string(),
                surface: ToolSurfaceKind::McpServer {
                    transport_kind: "stdio".to_string(),
                    agent_sources: vec![],
                },
                decision: decision_v1(
                    "mcp.internal_admin",
                    CapabilityExposure::Hidden,
                    CapabilityEligibility::Ineligible,
                    CapabilityReadiness::Blocked,
                    CapabilityFreshness::Fresh,
                    CapabilityDecisionScope::Live,
                    Some("Hidden by policy"),
                    None,
                ),
            },
        ];

        let panel = ToolsSettingsPanelModel::build(&entries, Locale::En);

        // Suppressed/hidden tool is completely absent.
        assert_eq!(panel.groups.total_visible(), 3);
        let serialized = serde_json::to_string(&panel).expect("serialize panel");
        assert!(!serialized.contains("Internal Admin Tool"));
        assert!(!serialized.contains("internal_admin"));

        // Grouping & native vs MCP separation.
        assert_eq!(panel.groups.ready.len(), 1);
        assert_eq!(panel.groups.blocked.len(), 1);
        assert_eq!(panel.groups.unknown.len(), 1);
        assert_eq!(panel.native_provider_actions.ready.len(), 1);
        assert_eq!(panel.native_provider_actions.blocked.len(), 0);
        assert_eq!(panel.mcp_servers.ready.len(), 0);
        assert_eq!(panel.mcp_servers.blocked.len(), 1);
        assert_eq!(panel.mcp_servers.unknown.len(), 1);

        // Live vs predicted + freshness.
        assert!(panel.groups.ready[0].is_live);
        assert_eq!(panel.groups.ready[0].scope_label, "Live");
        assert_eq!(panel.groups.ready[0].freshness_label, "Fresh");
        assert!(!panel.groups.blocked[0].is_live);
        assert_eq!(panel.groups.blocked[0].scope_label, "Predicted");
        assert_eq!(panel.groups.blocked[0].freshness_label, "Stale");

        // Host paths & credentials redacted from reason and next_action.
        let reason = panel.groups.blocked[0].safe_reason.as_deref().unwrap();
        let next_action = panel.groups.blocked[0].safe_next_action.as_deref().unwrap();
        assert!(!reason.contains("/home/tester"));
        assert!(!reason.contains("sk-secret1234567890"));
        assert!(!next_action.contains("/etc/shadow"));
        assert!(!next_action.contains("C:\\Users\\tester"));
    }

    #[test]
    fn sanitizer_redacts_header_values_and_key_value_embedded_host_paths() {
        let cleaned = sanitize_safe_ui_text(
            "X-API-Key: abcdef123456 cwd=/home/alice/private Authorization: Bearer tok_999",
        );
        assert!(!cleaned.contains("abcdef123456"), "header value leaked: {cleaned}");
        assert!(!cleaned.contains("/home/alice/private"), "embedded cwd path leaked: {cleaned}");
        assert!(!cleaned.contains("tok_999"), "Authorization Bearer value leaked: {cleaned}");
    }
}
