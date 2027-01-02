//! GitHub REST API v3 SCM driver.

use async_trait::async_trait;
use serde::Deserialize;

use super::{
    CheckStatus, CreateIssueInput, IssueDetail, IssueListQuery, IssueRef, IssueSummary,
    Mergeability, PullRequestAction, PullRequestCheck, PullRequestDetail, PullRequestListQuery,
    PullRequestRef, PullRequestState, PullRequestSummary, ScmClient, ScmDriver, ScmError,
    ScmMergeMethod, ScmProviderKind,
};

#[derive(Clone)]
pub struct GitHubDriver {
    client: ScmClient,
}

impl GitHubDriver {
    pub fn new(client: ScmClient) -> Self {
        Self { client }
    }

    fn api_base(&self, host: &str) -> String {
        if let Some(base) = self.client.override_base_url(host) {
            return base.trim_end_matches('/').to_string();
        }
        let lower = host.to_ascii_lowercase();
        if lower == "github.com" {
            "https://api.github.com".to_string()
        } else {
            format!("https://{host}/api/v3")
        }
    }
}

#[derive(Deserialize)]
struct GhPr {
    number: u64,
    title: String,
    state: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    merged: Option<bool>,
    #[serde(default)]
    merged_at: Option<String>,
    #[serde(default)]
    mergeable: Option<bool>,
    #[serde(default)]
    body: Option<String>,
    html_url: String,
    #[serde(default)]
    user: Option<GhUser>,
    #[serde(default)]
    head: Option<GhBranch>,
    #[serde(default)]
    base: Option<GhBranch>,
}

#[derive(Deserialize)]
struct GhUser {
    login: String,
}

#[derive(Deserialize)]
struct GhBranch {
    #[serde(rename = "ref")]
    ref_name: String,
    #[serde(default)]
    sha: Option<String>,
}

#[derive(Deserialize)]
struct GhIssue {
    number: u64,
    title: String,
    state: String,
    #[serde(default)]
    body: Option<String>,
    html_url: String,
    #[serde(default)]
    labels: Vec<GhLabel>,
    #[serde(default)]
    user: Option<GhUser>,
    #[serde(default)]
    pull_request: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct GhLabel {
    name: String,
}

#[derive(Deserialize)]
struct GhCheckRunsResponse {
    #[serde(default)]
    check_runs: Vec<GhCheckRun>,
}

#[derive(Deserialize)]
struct GhCheckRun {
    name: String,
    status: String,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
}

fn map_gh_pr_state(state: &str, merged: Option<bool>, merged_at: Option<&str>) -> PullRequestState {
    if merged == Some(true) || merged_at.is_some() {
        PullRequestState::Merged
    } else if state.eq_ignore_ascii_case("open") {
        PullRequestState::Open
    } else {
        PullRequestState::Closed
    }
}

fn map_gh_check(run: GhCheckRun) -> PullRequestCheck {
    let status = if !run.status.eq_ignore_ascii_case("completed") {
        CheckStatus::Pending
    } else {
        match run.conclusion.as_deref().unwrap_or("") {
            "success" | "neutral" | "skipped" => CheckStatus::Success,
            "cancelled" | "stale" => CheckStatus::Cancelled,
            "action_required" => CheckStatus::ActionRequired,
            _ => CheckStatus::Failure,
        }
    };
    PullRequestCheck {
        name: run.name,
        status,
        required: false,
        placeholder: false,
        url: run.html_url,
    }
}

#[async_trait]
impl ScmDriver for GitHubDriver {
    fn kind(&self) -> ScmProviderKind {
        ScmProviderKind::GitHub
    }

    async fn list_pull_requests(
        &self,
        query: &PullRequestListQuery,
    ) -> Result<Vec<PullRequestSummary>, ScmError> {
        let state = query.state.as_deref().unwrap_or("open");
        let limit = query.limit.unwrap_or(30).clamp(1, 100);
        let url = format!(
            "{}/repos/{}/pulls?state={state}&per_page={limit}",
            self.api_base(&query.host),
            query.repository
        );
        let items: Vec<GhPr> = self.client.get_json(&url, query.token.as_deref(), true).await?;
        Ok(items
            .into_iter()
            .map(|pr| PullRequestSummary {
                kind: ScmProviderKind::GitHub,
                host: query.host.clone(),
                repository: query.repository.clone(),
                number: pr.number,
                title: pr.title,
                state: map_gh_pr_state(&pr.state, pr.merged, pr.merged_at.as_deref()),
                draft: pr.draft,
                url: pr.html_url,
                author: pr.user.map(|u| u.login),
                head_ref: pr.head.as_ref().map(|h| h.ref_name.clone()),
                base_ref: pr.base.as_ref().map(|b| b.ref_name.clone()),
            })
            .collect())
    }

    async fn read_pull_request(
        &self,
        pr_ref: &PullRequestRef,
        token: Option<&str>,
    ) -> Result<PullRequestDetail, ScmError> {
        let base = self.api_base(&pr_ref.host);
        let url = format!("{base}/repos/{}/pulls/{}", pr_ref.repository, pr_ref.number);
        let pr: GhPr = self.client.get_json(&url, token, true).await?;

        let mut checks = Vec::new();
        if let Some(sha) = pr.head.as_ref().and_then(|h| h.sha.as_deref()) {
            let checks_url = format!("{base}/repos/{}/commits/{sha}/check-runs", pr_ref.repository);
            if let Ok(resp) = self
                .client
                .get_json::<GhCheckRunsResponse>(&checks_url, token, true)
                .await
            {
                checks = resp.check_runs.into_iter().map(map_gh_check).collect();
            }
        }

        let mergeability = match pr.mergeable {
            Some(true) => Mergeability::Mergeable,
            Some(false) => Mergeability::Conflicting,
            None => Mergeability::Unknown,
        };

        Ok(PullRequestDetail {
            summary: PullRequestSummary {
                kind: ScmProviderKind::GitHub,
                host: pr_ref.host.clone(),
                repository: pr_ref.repository.clone(),
                number: pr.number,
                title: pr.title,
                state: map_gh_pr_state(&pr.state, pr.merged, pr.merged_at.as_deref()),
                draft: pr.draft,
                url: pr.html_url,
                author: pr.user.map(|u| u.login),
                head_ref: pr.head.as_ref().map(|h| h.ref_name.clone()),
                base_ref: pr.base.as_ref().map(|b| b.ref_name.clone()),
            },
            body: pr.body.unwrap_or_default(),
            mergeability,
            checks,
        })
    }

    async fn comment_pull_request(
        &self,
        pr_ref: &PullRequestRef,
        body: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError> {
        let url = format!(
            "{}/repos/{}/issues/{}/comments",
            self.api_base(&pr_ref.host),
            pr_ref.repository,
            pr_ref.number
        );
        self.client
            .post_json_unit(&url, token, true, &serde_json::json!({ "body": body }))
            .await
    }

    async fn act_pull_request(
        &self,
        pr_ref: &PullRequestRef,
        action: PullRequestAction,
        merge_method: Option<ScmMergeMethod>,
        token: Option<&str>,
    ) -> Result<(), ScmError> {
        let base = self.api_base(&pr_ref.host);
        match action {
            PullRequestAction::Merge => {
                let url = format!(
                    "{base}/repos/{}/pulls/{}/merge",
                    pr_ref.repository, pr_ref.number
                );
                let method = match merge_method.unwrap_or(ScmMergeMethod::Merge) {
                    ScmMergeMethod::Merge => "merge",
                    ScmMergeMethod::Squash => "squash",
                    ScmMergeMethod::Rebase => "rebase",
                };
                self.client
                    .put_json_unit(&url, token, true, &serde_json::json!({ "merge_method": method }))
                    .await
            }
            PullRequestAction::Close => {
                let url = format!("{base}/repos/{}/pulls/{}", pr_ref.repository, pr_ref.number);
                self.client
                    .patch_json_unit(&url, token, true, &serde_json::json!({ "state": "closed" }))
                    .await
            }
            PullRequestAction::Reopen => {
                let url = format!("{base}/repos/{}/pulls/{}", pr_ref.repository, pr_ref.number);
                self.client
                    .patch_json_unit(&url, token, true, &serde_json::json!({ "state": "open" }))
                    .await
            }
            PullRequestAction::Ready => {
                let url = format!("{base}/repos/{}/pulls/{}", pr_ref.repository, pr_ref.number);
                self.client
                    .patch_json_unit(&url, token, true, &serde_json::json!({ "draft": false }))
                    .await
            }
            PullRequestAction::UpdateBranch => {
                let url = format!(
                    "{base}/repos/{}/pulls/{}/update-branch",
                    pr_ref.repository, pr_ref.number
                );
                self.client
                    .put_json_unit(&url, token, true, &serde_json::json!({}))
                    .await
            }
        }
    }

    async fn list_issues(&self, query: &IssueListQuery) -> Result<Vec<IssueSummary>, ScmError> {
        let state = query.state.as_deref().unwrap_or("open");
        let limit = query.limit.unwrap_or(30).clamp(1, 100);
        let url = format!(
            "{}/repos/{}/issues?state={state}&per_page={limit}",
            self.api_base(&query.host),
            query.repository
        );
        let items: Vec<GhIssue> = self.client.get_json(&url, query.token.as_deref(), true).await?;
        Ok(items
            .into_iter()
            .filter(|i| i.pull_request.is_none())
            .map(|i| IssueSummary {
                kind: ScmProviderKind::GitHub,
                host: query.host.clone(),
                repository: query.repository.clone(),
                number: i.number,
                title: i.title,
                state: i.state,
                url: i.html_url,
                labels: i.labels.into_iter().map(|l| l.name).collect(),
                author: i.user.map(|u| u.login),
            })
            .collect())
    }

    async fn read_issue(
        &self,
        issue_ref: &IssueRef,
        token: Option<&str>,
    ) -> Result<IssueDetail, ScmError> {
        let url = format!(
            "{}/repos/{}/issues/{}",
            self.api_base(&issue_ref.host),
            issue_ref.repository,
            issue_ref.number
        );
        let i: GhIssue = self.client.get_json(&url, token, true).await?;
        Ok(IssueDetail {
            summary: IssueSummary {
                kind: ScmProviderKind::GitHub,
                host: issue_ref.host.clone(),
                repository: issue_ref.repository.clone(),
                number: i.number,
                title: i.title,
                state: i.state,
                url: i.html_url,
                labels: i.labels.into_iter().map(|l| l.name).collect(),
                author: i.user.map(|u| u.login),
            },
            body: i.body.unwrap_or_default(),
            states: vec!["open".to_string(), "closed".to_string()],
        })
    }

    async fn create_issue(&self, input: &CreateIssueInput) -> Result<IssueSummary, ScmError> {
        let url = format!(
            "{}/repos/{}/issues",
            self.api_base(&input.host),
            input.repository
        );
        let body = serde_json::json!({
            "title": input.title,
            "body": input.body,
            "labels": input.labels,
            "assignees": input.assignees,
        });
        let created: GhIssue = self
            .client
            .post_json(&url, input.token.as_deref(), true, &body)
            .await?;
        Ok(IssueSummary {
            kind: ScmProviderKind::GitHub,
            host: input.host.clone(),
            repository: input.repository.clone(),
            number: created.number,
            title: created.title,
            state: created.state,
            url: created.html_url,
            labels: created.labels.into_iter().map(|l| l.name).collect(),
            author: created.user.map(|u| u.login),
        })
    }

    async fn comment_issue(
        &self,
        issue_ref: &IssueRef,
        body: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError> {
        let url = format!(
            "{}/repos/{}/issues/{}/comments",
            self.api_base(&issue_ref.host),
            issue_ref.repository,
            issue_ref.number
        );
        self.client
            .post_json_unit(&url, token, true, &serde_json::json!({ "body": body }))
            .await
    }

    async fn set_issue_state(
        &self,
        issue_ref: &IssueRef,
        state: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError> {
        let normalized = match state.trim().to_ascii_lowercase().as_str() {
            "open" | "reopen" => "open",
            "closed" | "close" => "closed",
            other => {
                return Err(ScmError::InvalidInput(format!(
                    "unsupported GitHub issue state: {other}"
                )));
            }
        };
        let url = format!(
            "{}/repos/{}/issues/{}",
            self.api_base(&issue_ref.host),
            issue_ref.repository,
            issue_ref.number
        );
        self.client
            .patch_json_unit(&url, token, true, &serde_json::json!({ "state": normalized }))
            .await
    }
}
