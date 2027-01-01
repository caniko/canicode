//! GitLab REST API v4 SCM driver.

use async_trait::async_trait;
use serde::Deserialize;

use super::{
    CheckStatus, CreateIssueInput, IssueDetail, IssueListQuery, IssueRef, IssueSummary,
    Mergeability, PullRequestAction, PullRequestCheck, PullRequestDetail, PullRequestListQuery,
    PullRequestRef, PullRequestState, PullRequestSummary, ScmClient, ScmDriver, ScmError,
    ScmMergeMethod, ScmProviderKind,
};

#[derive(Clone)]
pub struct GitLabDriver {
    client: ScmClient,
}

impl GitLabDriver {
    pub fn new(client: ScmClient) -> Self {
        Self { client }
    }

    fn api_base(&self, host: &str) -> String {
        if let Some(base) = self.client.override_base_url(host) {
            return base.trim_end_matches('/').to_string();
        }
        format!("https://{host}/api/v4")
    }

    fn encode_project(repo: &str) -> String {
        repo.replace('/', "%2F")
    }
}

#[derive(Deserialize)]
struct GlMr {
    iid: u64,
    title: String,
    state: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    work_in_progress: bool,
    #[serde(default)]
    has_conflicts: Option<bool>,
    #[serde(default)]
    description: Option<String>,
    web_url: String,
    #[serde(default)]
    author: Option<GlUser>,
    #[serde(default)]
    source_branch: Option<String>,
    #[serde(default)]
    target_branch: Option<String>,
    #[serde(default)]
    head_pipeline: Option<GlPipeline>,
}

#[derive(Deserialize)]
struct GlUser {
    username: String,
}

#[derive(Deserialize)]
struct GlPipeline {
    status: String,
    #[serde(default)]
    web_url: Option<String>,
}

#[derive(Deserialize)]
struct GlIssue {
    iid: u64,
    title: String,
    state: String,
    #[serde(default)]
    description: Option<String>,
    web_url: String,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    author: Option<GlUser>,
}

fn map_gl_state(state: &str) -> PullRequestState {
    match state.to_ascii_lowercase().as_str() {
        "opened" | "open" => PullRequestState::Open,
        "merged" => PullRequestState::Merged,
        _ => PullRequestState::Closed,
    }
}

fn map_gl_pipeline(p: GlPipeline) -> PullRequestCheck {
    let status = match p.status.as_str() {
        "success" | "skipped" => CheckStatus::Success,
        "running" | "pending" | "created" | "waiting_for_resource" | "preparing" => {
            CheckStatus::Pending
        }
        "canceled" | "cancelled" => CheckStatus::Cancelled,
        "manual" => CheckStatus::ActionRequired,
        _ => CheckStatus::Failure,
    };
    PullRequestCheck {
        name: "pipeline".to_string(),
        status,
        required: true,
        placeholder: false,
        url: p.web_url,
    }
}

#[async_trait]
impl ScmDriver for GitLabDriver {
    fn kind(&self) -> ScmProviderKind {
        ScmProviderKind::GitLab
    }

    async fn list_pull_requests(
        &self,
        query: &PullRequestListQuery,
    ) -> Result<Vec<PullRequestSummary>, ScmError> {
        let state = match query.state.as_deref().unwrap_or("open") {
            "open" | "opened" => "opened",
            "closed" => "closed",
            "merged" => "merged",
            _ => "all",
        };
        let limit = query.limit.unwrap_or(30).clamp(1, 100);
        let project = Self::encode_project(&query.repository);
        let url = format!(
            "{}/projects/{project}/merge_requests?state={state}&per_page={limit}",
            self.api_base(&query.host)
        );
        let items: Vec<GlMr> = self.client.get_json(&url, query.token.as_deref(), false).await?;
        Ok(items
            .into_iter()
            .map(|mr| PullRequestSummary {
                kind: ScmProviderKind::GitLab,
                host: query.host.clone(),
                repository: query.repository.clone(),
                number: mr.iid,
                title: mr.title,
                state: map_gl_state(&mr.state),
                draft: mr.draft || mr.work_in_progress,
                url: mr.web_url,
                author: mr.author.map(|a| a.username),
                head_ref: mr.source_branch,
                base_ref: mr.target_branch,
            })
            .collect())
    }

    async fn read_pull_request(
        &self,
        pr_ref: &PullRequestRef,
        token: Option<&str>,
    ) -> Result<PullRequestDetail, ScmError> {
        let project = Self::encode_project(&pr_ref.repository);
        let url = format!(
            "{}/projects/{project}/merge_requests/{}",
            self.api_base(&pr_ref.host),
            pr_ref.number
        );
        let mr: GlMr = self.client.get_json(&url, token, false).await?;
        let mergeability = match mr.has_conflicts {
            Some(false) => Mergeability::Mergeable,
            Some(true) => Mergeability::Conflicting,
            None => Mergeability::Unknown,
        };
        let checks = mr.head_pipeline.into_iter().map(map_gl_pipeline).collect();
        Ok(PullRequestDetail {
            summary: PullRequestSummary {
                kind: ScmProviderKind::GitLab,
                host: pr_ref.host.clone(),
                repository: pr_ref.repository.clone(),
                number: mr.iid,
                title: mr.title,
                state: map_gl_state(&mr.state),
                draft: mr.draft || mr.work_in_progress,
                url: mr.web_url,
                author: mr.author.map(|a| a.username),
                head_ref: mr.source_branch,
                base_ref: mr.target_branch,
            },
            body: mr.description.unwrap_or_default(),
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
        let project = Self::encode_project(&pr_ref.repository);
        let url = format!(
            "{}/projects/{project}/merge_requests/{}/notes",
            self.api_base(&pr_ref.host),
            pr_ref.number
        );
        self.client
            .post_json_unit(&url, token, false, &serde_json::json!({ "body": body }))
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
        let project = Self::encode_project(&pr_ref.repository);
        match action {
            PullRequestAction::Merge => {
                let url = format!(
                    "{base}/projects/{project}/merge_requests/{}/merge",
                    pr_ref.number
                );
                let squash = matches!(merge_method, Some(ScmMergeMethod::Squash));
                self.client
                    .put_json_unit(&url, token, false, &serde_json::json!({ "squash": squash }))
                    .await
            }
            PullRequestAction::Close => {
                let url = format!("{base}/projects/{project}/merge_requests/{}", pr_ref.number);
                self.client
                    .put_json_unit(&url, token, false, &serde_json::json!({ "state_event": "close" }))
                    .await
            }
            PullRequestAction::Reopen => {
                let url = format!("{base}/projects/{project}/merge_requests/{}", pr_ref.number);
                self.client
                    .put_json_unit(&url, token, false, &serde_json::json!({ "state_event": "reopen" }))
                    .await
            }
            PullRequestAction::Ready => {
                let url = format!("{base}/projects/{project}/merge_requests/{}", pr_ref.number);
                self.client
                    .put_json_unit(&url, token, false, &serde_json::json!({ "draft": false }))
                    .await
            }
            PullRequestAction::UpdateBranch => {
                let url = format!(
                    "{base}/projects/{project}/merge_requests/{}/rebase",
                    pr_ref.number
                );
                self.client
                    .put_json_unit(&url, token, false, &serde_json::json!({}))
                    .await
            }
        }
    }

    async fn list_issues(&self, query: &IssueListQuery) -> Result<Vec<IssueSummary>, ScmError> {
        let state = match query.state.as_deref().unwrap_or("open") {
            "open" | "opened" => "opened",
            "closed" => "closed",
            _ => "all",
        };
        let limit = query.limit.unwrap_or(30).clamp(1, 100);
        let project = Self::encode_project(&query.repository);
        let url = format!(
            "{}/projects/{project}/issues?state={state}&per_page={limit}",
            self.api_base(&query.host)
        );
        let items: Vec<GlIssue> = self.client.get_json(&url, query.token.as_deref(), false).await?;
        Ok(items
            .into_iter()
            .map(|i| IssueSummary {
                kind: ScmProviderKind::GitLab,
                host: query.host.clone(),
                repository: query.repository.clone(),
                number: i.iid,
                title: i.title,
                state: if i.state == "opened" {
                    "open".to_string()
                } else {
                    i.state
                },
                url: i.web_url,
                labels: i.labels,
                author: i.author.map(|a| a.username),
            })
            .collect())
    }

    async fn read_issue(
        &self,
        issue_ref: &IssueRef,
        token: Option<&str>,
    ) -> Result<IssueDetail, ScmError> {
        let project = Self::encode_project(&issue_ref.repository);
        let url = format!(
            "{}/projects/{project}/issues/{}",
            self.api_base(&issue_ref.host),
            issue_ref.number
        );
        let i: GlIssue = self.client.get_json(&url, token, false).await?;
        Ok(IssueDetail {
            summary: IssueSummary {
                kind: ScmProviderKind::GitLab,
                host: issue_ref.host.clone(),
                repository: issue_ref.repository.clone(),
                number: i.iid,
                title: i.title,
                state: if i.state == "opened" {
                    "open".to_string()
                } else {
                    i.state
                },
                url: i.web_url,
                labels: i.labels,
                author: i.author.map(|a| a.username),
            },
            body: i.description.unwrap_or_default(),
            states: vec!["open".to_string(), "closed".to_string()],
        })
    }

    async fn create_issue(&self, input: &CreateIssueInput) -> Result<IssueSummary, ScmError> {
        let project = Self::encode_project(&input.repository);
        let url = format!("{}/projects/{project}/issues", self.api_base(&input.host));
        let body = serde_json::json!({
            "title": input.title,
            "description": input.body,
            "labels": input.labels.join(","),
        });
        let created: GlIssue = self
            .client
            .post_json(&url, input.token.as_deref(), false, &body)
            .await?;
        Ok(IssueSummary {
            kind: ScmProviderKind::GitLab,
            host: input.host.clone(),
            repository: input.repository.clone(),
            number: created.iid,
            title: created.title,
            state: if created.state == "opened" {
                "open".to_string()
            } else {
                created.state
            },
            url: created.web_url,
            labels: created.labels,
            author: created.author.map(|a| a.username),
        })
    }

    async fn comment_issue(
        &self,
        issue_ref: &IssueRef,
        body: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError> {
        let project = Self::encode_project(&issue_ref.repository);
        let url = format!(
            "{}/projects/{project}/issues/{}/notes",
            self.api_base(&issue_ref.host),
            issue_ref.number
        );
        self.client
            .post_json_unit(&url, token, false, &serde_json::json!({ "body": body }))
            .await
    }

    async fn set_issue_state(
        &self,
        issue_ref: &IssueRef,
        state: &str,
        token: Option<&str>,
    ) -> Result<(), ScmError> {
        let event = match state.trim().to_ascii_lowercase().as_str() {
            "open" | "opened" | "reopen" => "reopen",
            "closed" | "close" => "close",
            other => {
                return Err(ScmError::InvalidInput(format!(
                    "unsupported GitLab issue state: {other}"
                )));
            }
        };
        let project = Self::encode_project(&issue_ref.repository);
        let url = format!(
            "{}/projects/{project}/issues/{}",
            self.api_base(&issue_ref.host),
            issue_ref.number
        );
        self.client
            .put_json_unit(&url, token, false, &serde_json::json!({ "state_event": event }))
            .await
    }
}
