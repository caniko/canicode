//! Source-control forge integration: GitHub, GitLab, and Forgejo/Codeberg ONLY.
//!
//! Deliberately excludes Jira, Linear, 1Password, Azure DevOps, Bitbucket, GitCafe,
//! and TanStack Source.

pub mod forgejo;
pub mod github;
pub mod gitlab;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use regex::Regex;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use thiserror::Error;
use url::Url;

use crate::egress::{EgressError, EgressPolicy, OutboundConnector};

pub use forgejo::ForgejoDriver;
pub use github::GitHubDriver;
pub use gitlab::GitLabDriver;

/// Supported built-in SCM provider families (strictly GitHub, GitLab, Forgejo/Codeberg).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScmProviderKind {
    GitHub,
    GitLab,
    Forgejo,
}

impl ScmProviderKind {
    pub const ALL: [Self; 3] = [Self::GitHub, Self::GitLab, Self::Forgejo];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::GitHub => "github",
            Self::GitLab => "gitlab",
            Self::Forgejo => "forgejo",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, ScmError> {
        let lower = raw.trim().to_ascii_lowercase();
        match lower.as_str() {
            "github" | "gh" => Ok(Self::GitHub),
            "gitlab" | "gl" => Ok(Self::GitLab),
            "forgejo" | "codeberg" | "gitea" => Ok(Self::Forgejo),
            other => Err(ScmError::UnsupportedProvider(other.to_string())),
        }
    }
}

/// Hosts/providers explicitly excluded from Canicode's SCM surface.
const EXCLUDED_PROVIDER_DOMAINS: &[&str] = &[
    "atlassian.net",
    "jira.com",
    "linear.app",
    "1password.com",
    "dev.azure.com",
    "visualstudio.com",
    "bitbucket.org",
    "gitcafe.com",
    "tanstack.com",
];

const EXCLUDED_PROVIDER_NAMES: &[&str] = &[
    "jira",
    "linear",
    "1password",
    "onepassword",
    "azure",
    "azure-devops",
    "azuredevops",
    "bitbucket",
    "gitcafe",
    "tanstack",
    "tanstack-source",
];

/// Returns true if a provider identifier or host belongs to an explicitly excluded tracker/host.
pub fn is_excluded_provider_or_host(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    let host = lower.split(':').next().unwrap_or(&lower);
    if EXCLUDED_PROVIDER_NAMES.contains(&lower.as_str()) {
        return true;
    }
    EXCLUDED_PROVIDER_DOMAINS
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

#[derive(Debug, Error)]
pub enum ScmError {
    #[error("unsupported SCM provider: {0}")]
    UnsupportedProvider(String),
    #[error("unsupported or excluded SCM host: {0}")]
    UnsupportedHost(String),
    #[error("invalid SCM input: {0}")]
    InvalidInput(String),
    #[error("egress policy blocked SCM request: {0}")]
    Egress(#[from] EgressError),
    #[error("SCM authentication required or rejected (HTTP {0})")]
    Unauthorized(u16),
    #[error("SCM resource not found (HTTP 404)")]
    NotFound,
    #[error("SCM rate limited (HTTP {status})")]
    RateLimited { status: u16 },
    #[error("SCM HTTP error (status {status}): {body}")]
    Http { status: u16, body: String },
    #[error("SCM transport error: {0}")]
    Transport(#[from] reqwest::Error),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScmRepositoryRef {
    pub kind: ScmProviderKind,
    pub host: String,
    pub repository: String,
    pub web_url: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PullRequestState {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckStatus {
    Success,
    Failure,
    Pending,
    Cancelled,
    ActionRequired,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mergeability {
    Mergeable,
    Conflicting,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StandingChecks {
    Passing,
    Failing,
    Pending,
    None,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestStanding {
    pub state: PullRequestState,
    pub checks: StandingChecks,
    pub mergeability: Mergeability,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheck {
    pub name: String,
    pub status: CheckStatus,
    pub required: bool,
    pub placeholder: bool,
    pub url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestSummary {
    pub kind: ScmProviderKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub title: String,
    pub state: PullRequestState,
    pub draft: bool,
    pub url: String,
    pub author: Option<String>,
    pub head_ref: Option<String>,
    pub base_ref: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestDetail {
    pub summary: PullRequestSummary,
    pub body: String,
    pub mergeability: Mergeability,
    pub checks: Vec<PullRequestCheck>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestRef {
    pub kind: ScmProviderKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
}

#[derive(Clone, Debug, Default)]
pub struct PullRequestListQuery {
    pub host: String,
    pub repository: String,
    pub state: Option<String>,
    pub limit: Option<u32>,
    pub token: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PullRequestAction {
    Merge,
    Close,
    Reopen,
    Ready,
    UpdateBranch,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScmMergeMethod {
    Merge,
    Squash,
    Rebase,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueSummary {
    pub kind: ScmProviderKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub title: String,
    pub state: String,
    pub url: String,
    pub labels: Vec<String>,
    pub author: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetail {
    pub summary: IssueSummary,
    pub body: String,
    pub states: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueRef {
    pub kind: ScmProviderKind,
    pub host: String,
    pub repository: String,
    pub number: u64,
}

#[derive(Clone, Debug, Default)]
pub struct IssueListQuery {
    pub host: String,
    pub repository: String,
    pub state: Option<String>,
    pub limit: Option<u32>,
    pub token: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CreateIssueInput {
    pub host: String,
    pub repository: String,
    pub title: String,
    pub body: String,
    pub labels: Vec<String>,
    pub assignees: Vec<String>,
    pub token: Option<String>,
}

/// Computes `PullRequestStanding` matching `WorkflowForge.ts::standingOf`.
pub fn standing_of(detail: &PullRequestDetail) -> PullRequestStanding {
    let listed: Vec<&PullRequestCheck> = detail.checks.iter().filter(|c| !c.placeholder).collect();
    let has_required = listed.iter().any(|c| c.required);
    let counted: Vec<&PullRequestCheck> = if has_required {
        listed.into_iter().filter(|c| c.required).collect()
    } else {
        listed
    };

    let failing = counted.iter().any(|c| {
        matches!(
            c.status,
            CheckStatus::Failure | CheckStatus::Cancelled | CheckStatus::ActionRequired
        )
    });
    let pending = counted.iter().any(|c| c.status == CheckStatus::Pending);

    let checks = if counted.is_empty() {
        StandingChecks::None
    } else if pending {
        StandingChecks::Pending
    } else if failing {
        StandingChecks::Failing
    } else {
        StandingChecks::Passing
    };

    PullRequestStanding {
        state: detail.summary.state,
        checks,
        mergeability: detail.mergeability,
        url: detail.summary.url.clone(),
    }
}

/// Parses an HTTPS or SSH git remote URL into a supported SCM repository reference.
pub fn parse_remote_url(
    raw: &str,
    custom_hosts: &BTreeMap<String, ScmProviderKind>,
) -> Result<ScmRepositoryRef, ScmError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ScmError::InvalidInput("empty remote URL".to_string()));
    }

    let (host, path) = if let Some(rest) = trimmed.strip_prefix("git@") {
        let Some((h, p)) = rest.split_once(':') else {
            return Err(ScmError::InvalidInput(format!("invalid SCP remote URL: {trimmed}")));
        };
        (h.to_ascii_lowercase(), p.to_string())
    } else if let Ok(url) = Url::parse(trimmed) {
        let host = url
            .host_str()
            .ok_or_else(|| ScmError::InvalidInput(format!("remote URL missing host: {trimmed}")))?
            .to_ascii_lowercase();
        let host_with_port = match url.port() {
            Some(port) => format!("{host}:{port}"),
            None => host,
        };
        (host_with_port, url.path().trim_start_matches('/').to_string())
    } else {
        return Err(ScmError::InvalidInput(format!("unrecognized remote URL: {trimmed}")));
    };

    if is_excluded_provider_or_host(&host) {
        return Err(ScmError::UnsupportedHost(host));
    }

    let bare_host = host.split(':').next().unwrap_or(&host);
    let kind = if let Some(&mapped) = custom_hosts.get(&host).or_else(|| custom_hosts.get(bare_host))
    {
        mapped
    } else if bare_host == "github.com" {
        ScmProviderKind::GitHub
    } else if bare_host == "gitlab.com" {
        ScmProviderKind::GitLab
    } else if bare_host == "codeberg.org" {
        ScmProviderKind::Forgejo
    } else {
        return Err(ScmError::UnsupportedHost(host));
    };

    let repo = path
        .trim_matches('/')
        .strip_suffix(".git")
        .unwrap_or_else(|| path.trim_matches('/'))
        .to_string();
    if !repo.contains('/') {
        return Err(ScmError::InvalidInput(format!(
            "repository path must contain owner/repo: {repo}"
        )));
    }

    Ok(ScmRepositoryRef {
        kind,
        web_url: format!("https://{host}/{repo}"),
        host,
        repository: repo,
    })
}

/// Detects whether a shell command merges or closes a PR/MR on GitHub, GitLab, or Forgejo.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClosedChangeRequests {
    None,
    Any,
    Named(BTreeSet<u64>),
}

pub fn change_requests_closed_by(command: &str) -> ClosedChangeRequests {
    let patterns = [
        Regex::new(r"(?i)\bgh\s+(?:pr|stack)\s+(?:merge|close)\b").unwrap(),
        Regex::new(r"(?i)\bglab\s+mr\s+(?:merge|close)\b").unwrap(),
        Regex::new(r"(?i)\b(?:tea|fj)\s+(?:pr|pulls?)\s+(?:merge|close)\b").unwrap(),
    ];
    let num_re = Regex::new(r"^#?(\d+)$|/(?:pulls?|merge_requests)/(\d+)/?$").unwrap();

    let mut matched = false;
    let mut named = BTreeSet::new();

    for pat in &patterns {
        for m in pat.find_iter(command) {
            matched = true;
            let tail = command[m.end()..].split([';', '&', '|', '\n']).next().unwrap_or("");
            let mut found_target = None;
            for word in tail.split_whitespace() {
                if word.starts_with('#') && word.len() > 1 && !word[1..].chars().all(|c| c.is_ascii_digit()) {
                    break;
                }
                let cleaned = word.trim_matches(|c| c == '"' || c == '\'');
                if cleaned.starts_with('-') {
                    continue;
                }
                if let Some(cap) = num_re.captures(cleaned) {
                    let digits = cap.get(1).or_else(|| cap.get(2)).map(|g| g.as_str());
                    if let Some(Ok(n)) = digits.map(str::parse::<u64>) {
                        found_target = Some(n);
                        break;
                    }
                }
            }
            match found_target {
                Some(n) => {
                    named.insert(n);
                }
                None => return ClosedChangeRequests::Any,
            }
        }
    }

    if !matched {
        ClosedChangeRequests::None
    } else if named.is_empty() {
        ClosedChangeRequests::Any
    } else {
        ClosedChangeRequests::Named(named)
    }
}

/// Shared outbound HTTP client for SCM drivers enforcing `OutboundConnector` egress auditing.
#[derive(Clone)]
pub struct ScmClient {
    http: reqwest::Client,
    egress: Arc<OutboundConnector>,
    base_url_overrides: Arc<BTreeMap<String, String>>,
}

impl ScmClient {
    pub fn new(egress: Arc<OutboundConnector>) -> Result<Self, ScmError> {
        Self::with_overrides(egress, BTreeMap::new())
    }

    pub fn with_overrides(
        egress: Arc<OutboundConnector>,
        base_url_overrides: BTreeMap<String, String>,
    ) -> Result<Self, ScmError> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()?;
        Ok(Self {
            http,
            egress,
            base_url_overrides: Arc::new(base_url_overrides),
        })
    }

    pub fn override_base_url(&self, host: &str) -> Option<&str> {
        self.base_url_overrides
            .get(host)
            .or_else(|| self.base_url_overrides.get(&host.to_ascii_lowercase()))
            .map(String::as_str)
    }

    fn build_headers(token: Option<&str>, github_accept: bool) -> Result<HeaderMap, ScmError> {
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static("canicode-server/0.1"));
        if github_accept {
            headers.insert(
                ACCEPT,
                HeaderValue::from_static("application/vnd.github+json"),
            );
        } else {
            headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        }
        if let Some(tok) = token.map(str::trim).filter(|t| !t.is_empty()) {
            let val = HeaderValue::from_str(&format!("Bearer {tok}"))
                .map_err(|_| ScmError::InvalidInput("invalid bearer token header".to_string()))?;
            headers.insert(AUTHORIZATION, val);
        }
        Ok(headers)
    }

    fn check_egress(&self, method: &str, url: &str) -> Result<(), ScmError> {
        self.egress.audit_and_authorize("scm", method, url)?;
        Ok(())
    }

    async fn handle_status(resp: reqwest::Response) -> Result<reqwest::Response, ScmError> {
        let status = resp.status();
        if status.is_success() {
            return Ok(resp);
        }
        let code = status.as_u16();
        let body = resp.text().await.unwrap_or_default();
        match code {
            401 | 403 => Err(ScmError::Unauthorized(code)),
            404 => Err(ScmError::NotFound),
            429 => Err(ScmError::RateLimited { status: code }),
            _ => Err(ScmError::Http { status: code, body }),
        }
    }

    pub async fn get_json<T: DeserializeOwned>(
        &self,
        url: &str,
        token: Option<&str>,
        github_accept: bool,
    ) -> Result<T, ScmError> {
        self.check_egress("HTTP", url)?;
        let headers = Self::build_headers(token, github_accept)?;
        let resp = self.http.get(url).headers(headers).send().await?;
        let resp = Self::handle_status(resp).await?;
        Ok(resp.json::<T>().await?)
    }

    pub async fn post_json<B: Serialize, T: DeserializeOwned>(
        &self,
        url: &str,
        token: Option<&str>,
        github_accept: bool,
        body: &B,
    ) -> Result<T, ScmError> {
        self.check_egress("HTTP", url)?;
        let headers = Self::build_headers(token, github_accept)?;
        let resp = self.http.post(url).headers(headers).json(body).send().await?;
        let resp = Self::handle_status(resp).await?;
        Ok(resp.json::<T>().await?)
    }

    pub async fn post_json_unit<B: Serialize>(
        &self,
        url: &str,
        token: Option<&str>,
        github_accept: bool,
        body: &B,
    ) -> Result<(), ScmError> {
        self.check_egress("HTTP", url)?;
        let headers = Self::build_headers(token, github_accept)?;
        let resp = self.http.post(url).headers(headers).json(body).send().await?;
        let _ = Self::handle_status(resp).await?;
        Ok(())
    }

    pub async fn put_json_unit<B: Serialize>(
        &self,
        url: &str,
        token: Option<&str>,
        github_accept: bool,
        body: &B,
    ) -> Result<(), ScmError> {
        self.check_egress("HTTP", url)?;
        let headers = Self::build_headers(token, github_accept)?;
        let resp = self.http.put(url).headers(headers).json(body).send().await?;
        let _ = Self::handle_status(resp).await?;
        Ok(())
    }

    pub async fn patch_json_unit<B: Serialize>(
        &self,
        url: &str,
        token: Option<&str>,
        github_accept: bool,
        body: &B,
    ) -> Result<(), ScmError> {
        self.check_egress("HTTP", url)?;
        let headers = Self::build_headers(token, github_accept)?;
        let resp = self.http.patch(url).headers(headers).json(body).send().await?;
        let _ = Self::handle_status(resp).await?;
        Ok(())
    }
}

#[async_trait]
pub trait ScmDriver: Send + Sync {
    fn kind(&self) -> ScmProviderKind;

    async fn list_pull_requests(
        &self,
        query: &PullRequestListQuery,
    ) -> Result<Vec<PullRequestSummary>, ScmError>;

    async fn read_pull_request(
        &self,
        pr_ref: &PullRequestRef,
        token: Option<&str>,
    ) -> Result<PullRequestDetail, ScmError>;

    async fn comment_pull_request(
        &self,
        pr_ref: &PullRequestRef,
        body: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError>;

    async fn act_pull_request(
        &self,
        pr_ref: &PullRequestRef,
        action: PullRequestAction,
        merge_method: Option<ScmMergeMethod>,
        token: Option<&str>,
    ) -> Result<(), ScmError>;

    async fn list_issues(&self, query: &IssueListQuery) -> Result<Vec<IssueSummary>, ScmError>;

    async fn read_issue(
        &self,
        issue_ref: &IssueRef,
        token: Option<&str>,
    ) -> Result<IssueDetail, ScmError>;

    async fn create_issue(&self, input: &CreateIssueInput) -> Result<IssueSummary, ScmError>;

    async fn comment_issue(
        &self,
        issue_ref: &IssueRef,
        body: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError>;

    async fn set_issue_state(
        &self,
        issue_ref: &IssueRef,
        state: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError>;
}

/// Built-in SCM driver registry containing strictly GitHub, GitLab, and Forgejo/Codeberg.
pub struct ScmRegistry {
    drivers: BTreeMap<ScmProviderKind, Arc<dyn ScmDriver>>,
    custom_hosts: BTreeMap<String, ScmProviderKind>,
}

impl ScmRegistry {
    pub fn new(client: ScmClient) -> Self {
        let mut drivers: BTreeMap<ScmProviderKind, Arc<dyn ScmDriver>> = BTreeMap::new();
        drivers.insert(ScmProviderKind::GitHub, Arc::new(GitHubDriver::new(client.clone())));
        drivers.insert(ScmProviderKind::GitLab, Arc::new(GitLabDriver::new(client.clone())));
        drivers.insert(ScmProviderKind::Forgejo, Arc::new(ForgejoDriver::new(client)));
        Self {
            drivers,
            custom_hosts: BTreeMap::new(),
        }
    }

    pub fn default_production() -> Result<Self, ScmError> {
        let egress = Arc::new(OutboundConnector::from_env(EgressPolicy::StandardHttp)?);
        Ok(Self::new(ScmClient::new(egress)?))
    }

    pub fn register_host(
        &mut self,
        host: impl Into<String>,
        kind: ScmProviderKind,
    ) -> Result<(), ScmError> {
        let host = host.into().trim().to_ascii_lowercase();
        if host.is_empty() || is_excluded_provider_or_host(&host) {
            return Err(ScmError::UnsupportedHost(host));
        }
        self.custom_hosts.insert(host, kind);
        Ok(())
    }

    pub fn supported_kinds(&self) -> Vec<ScmProviderKind> {
        self.drivers.keys().copied().collect()
    }

    pub fn driver(&self, kind: ScmProviderKind) -> &Arc<dyn ScmDriver> {
        self.drivers
            .get(&kind)
            .expect("built-in SCM driver always registered")
    }

    pub fn resolve_remote(&self, raw: &str) -> Result<ScmRepositoryRef, ScmError> {
        parse_remote_url(raw, &self.custom_hosts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, routing::get};
    use crate::egress::OutboundConnectorConfig;
    use tokio::net::TcpListener;

    #[test]
    fn supports_only_github_gitlab_forgejo_and_rejects_excluded() {
        assert_eq!(ScmProviderKind::ALL.len(), 3);
        assert_eq!(ScmProviderKind::parse("github").unwrap(), ScmProviderKind::GitHub);
        assert_eq!(ScmProviderKind::parse("gitlab").unwrap(), ScmProviderKind::GitLab);
        assert_eq!(ScmProviderKind::parse("codeberg").unwrap(), ScmProviderKind::Forgejo);
        assert_eq!(ScmProviderKind::parse("forgejo").unwrap(), ScmProviderKind::Forgejo);

        for excluded in [
            "jira",
            "linear",
            "1password",
            "azure-devops",
            "bitbucket",
            "gitcafe",
            "tanstack-source",
        ] {
            assert!(ScmProviderKind::parse(excluded).is_err());
            assert!(is_excluded_provider_or_host(excluded));
        }

        let mut custom = BTreeMap::new();
        custom.insert("git.tartanoglu.com".to_string(), ScmProviderKind::Forgejo);
        assert_eq!(
            parse_remote_url("git@github.com:org/repo.git", &custom).unwrap().kind,
            ScmProviderKind::GitHub
        );
        assert_eq!(
            parse_remote_url("https://gitlab.com/group/sub/repo.git", &custom).unwrap().kind,
            ScmProviderKind::GitLab
        );
        assert_eq!(
            parse_remote_url("https://codeberg.org/can/proj", &custom).unwrap().kind,
            ScmProviderKind::Forgejo
        );
        assert_eq!(
            parse_remote_url("https://git.tartanoglu.com/can/proj.git", &custom).unwrap().kind,
            ScmProviderKind::Forgejo
        );

        for forbidden_url in [
            "https://bitbucket.org/org/repo.git",
            "https://dev.azure.com/org/proj/_git/repo",
            "https://gitcafe.com/org/repo.git",
            "https://acme.atlassian.net/browse/ENG-1",
            "https://linear.app/acme/issue/ENG-1",
            "https://my.1password.com/vaults",
            "https://tanstack.com/source/repo",
        ] {
            assert!(matches!(
                parse_remote_url(forbidden_url, &custom),
                Err(ScmError::UnsupportedHost(_))
            ));
        }
    }

    #[test]
    fn change_request_close_command_detection() {
        assert_eq!(
            change_requests_closed_by("gh pr merge 42 --squash"),
            ClosedChangeRequests::Named(BTreeSet::from([42]))
        );
        assert_eq!(
            change_requests_closed_by("glab mr close 7"),
            ClosedChangeRequests::Named(BTreeSet::from([7]))
        );
        assert_eq!(
            change_requests_closed_by("tea pr merge #19"),
            ClosedChangeRequests::Named(BTreeSet::from([19]))
        );
        assert_eq!(change_requests_closed_by("gh pr merge"), ClosedChangeRequests::Any);
        assert_eq!(change_requests_closed_by("git status"), ClosedChangeRequests::None);
    }

    #[test]
    fn standing_of_prioritizes_required_and_pending() {
        let detail = PullRequestDetail {
            summary: PullRequestSummary {
                kind: ScmProviderKind::GitHub,
                host: "github.com".into(),
                repository: "o/r".into(),
                number: 1,
                title: "t".into(),
                state: PullRequestState::Open,
                draft: false,
                url: "https://github.com/o/r/pull/1".into(),
                author: None,
                head_ref: None,
                base_ref: None,
            },
            body: String::new(),
            mergeability: Mergeability::Mergeable,
            checks: vec![
                PullRequestCheck {
                    name: "opt-fail".into(),
                    status: CheckStatus::Failure,
                    required: false,
                    placeholder: false,
                    url: None,
                },
                PullRequestCheck {
                    name: "req-ok".into(),
                    status: CheckStatus::Success,
                    required: true,
                    placeholder: false,
                    url: None,
                },
            ],
        };
        assert_eq!(standing_of(&detail).checks, StandingChecks::Passing);
    }

    #[tokio::test]
    async fn github_gitlab_forgejo_drivers_against_mock_http() {
        let app = Router::new()
            .route(
                "/repos/acme/app/pulls",
                get(|| async {
                    Json(serde_json::json!([{
                        "number": 12,
                        "title": "GH PR",
                        "state": "open",
                        "draft": false,
                        "html_url": "https://github.com/acme/app/pull/12",
                        "user": { "login": "alice" }
                    }]))
                }),
            )
            .route(
                "/projects/acme%2Fapp/merge_requests",
                get(|| async {
                    Json(serde_json::json!([{
                        "iid": 34,
                        "title": "GL MR",
                        "state": "opened",
                        "draft": false,
                        "web_url": "https://gitlab.com/acme/app/-/merge_requests/34",
                        "author": { "username": "bob" }
                    }]))
                }),
            )
            .route(
                "/repos/acme/app/issues",
                get(|| async {
                    Json(serde_json::json!([{
                        "number": 56,
                        "title": "FJ Issue",
                        "state": "open",
                        "html_url": "https://codeberg.org/acme/app/issues/56",
                        "labels": [{ "name": "bug" }],
                        "user": { "login": "carol" }
                    }]))
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://{addr}");
        let mut overrides = BTreeMap::new();
        overrides.insert("github.com".to_string(), base.clone());
        overrides.insert("gitlab.com".to_string(), base.clone());
        overrides.insert("codeberg.org".to_string(), base);

        let cfg = OutboundConnectorConfig { policy: EgressPolicy::StandardHttp, ..Default::default() };
        let egress = Arc::new(OutboundConnector::new(cfg).unwrap());
        let client = ScmClient::with_overrides(egress, overrides).unwrap();
        let registry = ScmRegistry::new(client);

        let gh_prs = registry
            .driver(ScmProviderKind::GitHub)
            .list_pull_requests(&PullRequestListQuery {
                host: "github.com".into(),
                repository: "acme/app".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(gh_prs.len(), 1);
        assert_eq!(gh_prs[0].number, 12);

        let gl_mrs = registry
            .driver(ScmProviderKind::GitLab)
            .list_pull_requests(&PullRequestListQuery {
                host: "gitlab.com".into(),
                repository: "acme/app".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(gl_mrs.len(), 1);
        assert_eq!(gl_mrs[0].number, 34);

        let fj_issues = registry
            .driver(ScmProviderKind::Forgejo)
            .list_issues(&IssueListQuery {
                host: "codeberg.org".into(),
                repository: "acme/app".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(fj_issues.len(), 1);
        assert_eq!(fj_issues[0].number, 56);

        server.abort();
    }
}
