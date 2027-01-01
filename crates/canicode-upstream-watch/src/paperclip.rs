use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use regex::Regex;
use reqwest::Client;
use rusqlite::params;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::ledger::Ledger;
use crate::wave_preflight::WavePreflightReport;

pub fn valid_paperclip_url(url: &str) -> bool {
    let re = Regex::new(r"^http://(?:127\.0\.0\.1|\[::1\])(?::(\d+))?/?$").unwrap();
    let Some(caps) = re.captures(url) else {
        return false;
    };
    if let Some(port_match) = caps.get(1) {
        let Ok(port) = port_match.as_str().parse::<u32>() else {
            return false;
        };
        return (1..=65535).contains(&port);
    }
    true
}

pub fn read_credential(key_file: &Path) -> Result<String> {
    let meta = fs::symlink_metadata(key_file)
        .with_context(|| format!("failed to stat credential file {}", key_file.display()))?;
    if !meta.file_type().is_file() {
        bail!("credential path must be a regular file");
    }
    let mode = meta.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        bail!(
            "credential file {} must not be group- or world-accessible (mode {:04o})",
            key_file.display(),
            mode
        );
    }
    let raw = fs::read_to_string(key_file)
        .with_context(|| format!("failed to read credential file {}", key_file.display()))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("credential file is empty");
    }
    Ok(trimmed.to_string())
}

pub struct PaperclipClient {
    base_url: String,
    token: String,
    http: Client,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliverySummary {
    pub fast_lane_delivered: usize,
    pub waves_opened: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntegrationSummary {
    pub active_waves_checked: usize,
    pub active_cycles_checked: usize,
    pub transitioned: usize,
}

#[derive(Debug, Clone)]
struct CompanyRoute {
    issues_path: String,
    project_id: String,
    lead_id: String,
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

impl PaperclipClient {
    pub fn connect(url: &str, key_file: &Path) -> Result<Self> {
        if !valid_paperclip_url(url) {
            bail!("Paperclip API URL must use http with literal loopback 127.0.0.1 or [::1]");
        }
        let token = read_credential(key_file)?;
        let http = Client::builder().timeout(Duration::from_secs(15)).build()?;
        Ok(Self {
            base_url: url.trim_end_matches('/').to_string(),
            token,
            http,
        })
    }

    pub async fn get_json(&self, path: &str) -> Result<(Value, reqwest::header::HeaderMap)> {
        let resp = self
            .http
            .get(format!("{}{path}", self.base_url))
            .bearer_auth(&self.token)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .context("Paperclip GET failed")?;
        if resp.status().as_u16() != 200 {
            bail!(
                "Paperclip returned HTTP {}; request not confirmed",
                resp.status().as_u16()
            );
        }
        let headers = resp.headers().clone();
        let data: Value = resp.json().await.context("invalid Paperclip JSON")?;
        Ok((data, headers))
    }

    pub async fn post_json(&self, path: &str, body: &Value) -> Result<Value> {
        let resp = self
            .http
            .post(format!("{}{path}", self.base_url))
            .bearer_auth(&self.token)
            .header(reqwest::header::ACCEPT, "application/json")
            .json(body)
            .send()
            .await
            .context("Paperclip POST failed")?;
        let status = resp.status().as_u16();
        if status != 200 && status != 201 {
            bail!("Paperclip returned HTTP {status}; request not confirmed");
        }
        let data: Value = resp.json().await.context("invalid Paperclip JSON")?;
        Ok(data)
    }

    async fn resolve_route(&self, prefix: &str) -> Result<CompanyRoute> {
        let (company_name, project_name, project_key, lead_title, lead_key) = match prefix {
            "SEC" => (
                "Security",
                "Security intake",
                "security-intake",
                "Security chief",
                "security-chief",
            ),
            _ => (
                "Engineering",
                "canicode",
                "software-canicode",
                "Engineering lead",
                "software-lead",
            ),
        };

        let (companies, _) = self.get_json("/api/companies").await?;
        let company_id = companies
            .as_array()
            .and_then(|arr| {
                arr.iter()
                    .find(|c| c.get("name").and_then(Value::as_str) == Some(company_name))
            })
            .and_then(|c| c.get("id").and_then(Value::as_str))
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("Paperclip {company_name} is missing or ambiguous"))?
            .to_string();

        let company_path = format!("/api/companies/{company_id}");
        let (projects, _) = self.get_json(&format!("{company_path}/projects")).await?;
        let project_id = projects
            .as_array()
            .and_then(|arr| {
                arr.iter().find(|p| {
                    let n = p.get("name").and_then(Value::as_str);
                    let u = p.get("urlKey").and_then(Value::as_str);
                    n == Some(project_name)
                        || n == Some(project_key)
                        || u == Some(project_name)
                        || u == Some(project_key)
                })
            })
            .and_then(|p| p.get("id").and_then(Value::as_str))
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("Paperclip {project_key} is missing or ambiguous"))?
            .to_string();

        let (agents, _) = self.get_json(&format!("{company_path}/agents")).await?;
        let lead_id = agents
            .as_array()
            .and_then(|arr| {
                arr.iter().find(|a| {
                    let n = a.get("name").and_then(Value::as_str);
                    let u = a.get("urlKey").and_then(Value::as_str);
                    let t = a.get("title").and_then(Value::as_str);
                    n == Some(lead_title)
                        || n == Some(lead_key)
                        || u == Some(lead_key)
                        || t == Some(lead_title)
                })
            })
            .and_then(|a| a.get("id").and_then(Value::as_str))
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("Paperclip {lead_key} is missing or ambiguous"))?
            .to_string();

        Ok(CompanyRoute {
            issues_path: format!("{company_path}/issues"),
            project_id,
            lead_id,
        })
    }

    async fn create_confirmed_ticket(
        &self,
        route: &CompanyRoute,
        idempotency_key: &str,
        title: &str,
        body: &str,
        priority: &str,
    ) -> Result<String> {
        let marker = format!("Canicode-Watch-Receipt: sha256:{}", sha256_hex(idempotency_key));
        let description = format!("{marker}\n{body}");
        let resp = self
            .post_json(
                &route.issues_path,
                &json!({
                    "title": title,
                    "description": description,
                    "projectId": route.project_id,
                    "assigneeAgentId": route.lead_id,
                    "status": "todo",
                    "priority": priority,
                    "visibility": "private",
                    "allowDuplicate": true,
                    "idempotencyKey": idempotency_key,
                }),
            )
            .await?;

        let id = resp
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("Paperclip did not confirm the ticket"))?;
        if resp.get("status").and_then(Value::as_str) == Some("skipped") {
            bail!("Paperclip skipped ticket creation; delivery not confirmed");
        }
        Ok(id.to_string())
    }
}

/// Delivers pending fast-lane security/rewrite alerts and (unless `skip_wave`) milestone wave tickets.
/// Never marks an event delivered or activates a wave until Paperclip returns a confirmed ticket ID.
pub fn deliver_pending(
    ledger: &Ledger,
    client: &PaperclipClient,
    preflight: Option<&WavePreflightReport>,
    skip_wave: bool,
) -> Result<DeliverySummary> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let conn = ledger.conn();
    let mut fast_lane_delivered = 0usize;
    let mut waves_opened = 0usize;

    let mut stmt = conn.prepare(
        "SELECT event_key, kind, updated_at FROM fast_lane_events
         WHERE acknowledged = 0 AND (delivered_at IS NULL OR delivered_at <> updated_at)
         ORDER BY event_key",
    )?;
    let pending_events: Vec<(String, String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    if !pending_events.is_empty() {
        let sec_route = rt.block_on(client.resolve_route("SEC"))?;
        let summary_lines: Vec<String> = pending_events
            .iter()
            .take(40)
            .map(|(k, kind, _)| format!("- {kind}: {k}"))
            .collect();
        let digest = sha256_hex(&serde_json::to_string(&pending_events)?);
        let body = format!("Batch: {digest}\n{}", summary_lines.join("\n"));
        let issue_id = rt.block_on(client.create_confirmed_ticket(
            &sec_route,
            "canicode:fast-lane:SEC",
            "Canicode security and ref-rewrite fast lane",
            &body,
            "high",
        ))?;

        conn.execute_batch("BEGIN IMMEDIATE")?;
        let tx_res: Result<()> = (|| {
            for (event_key, _, updated_at) in &pending_events {
                conn.execute(
                    "UPDATE fast_lane_events SET delivered_at = ?1, issue = ?2 WHERE event_key = ?3",
                    params![updated_at, issue_id, event_key],
                )?;
            }
            Ok(())
        })();
        match tx_res {
            Ok(()) => conn.execute_batch("COMMIT")?,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(e);
            }
        }
        fast_lane_delivered = pending_events.len();
    }

    if !skip_wave {
        let active_wave_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM waves WHERE state = 'active')",
                [],
                |row| row.get::<_, i64>(0),
            )?
            != 0;
        if !active_wave_exists {
            let mut wave_stmt = conn.prepare(
                "SELECT branch, base_tag, target_tag, target_commit FROM waves WHERE state = 'pending' LIMIT 1",
            )?;
            let pending_wave: Option<(String, String, String, String)> = wave_stmt
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })?
                .next()
                .transpose()?;
            if let Some((branch, base_tag, target_tag, target_commit)) = pending_wave {
                if let Some(report) = preflight
                    && (report.base_tag != base_tag
                        || report.target_tag != target_tag
                        || report.target_commit != target_commit)
                {
                    bail!(
                        "preflight report ({} -> {} @ {}) does not match pending wave ({base_tag} -> {target_tag} @ {target_commit})",
                        report.base_tag,
                        report.target_tag,
                        report.target_commit
                    );
                }
                let sof_route = rt.block_on(client.resolve_route("SOF"))?;
                let title = format!("Canicode t3code wave: {base_tag} -> {target_tag}");
                let body = match preflight {
                    Some(r) => crate::wave_preflight::render_wave_preflight_markdown(r),
                    None => format!("Wave branch: `{branch}`\nTarget commit: `{target_commit}`"),
                };
                let issue_id = rt.block_on(client.create_confirmed_ticket(
                    &sof_route,
                    &format!("canicode:wave:{target_tag}"),
                    &title,
                    &body,
                    "medium",
                ))?;
                conn.execute(
                    "UPDATE waves SET state = 'active', issue = ?1 WHERE branch = ?2 AND state = 'pending'",
                    params![issue_id, branch],
                )?;
                waves_opened = 1;
            }
        }
    }

    Ok(DeliverySummary {
        fast_lane_delivered,
        waves_opened,
    })
}

/// Checks active waves and cycle_runs against Paperclip and transitions completed ones.
pub fn advance_integration_queue(
    ledger: &Ledger,
    client: &PaperclipClient,
    dry_run: bool,
) -> Result<IntegrationSummary> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let conn = ledger.conn();

    // Ensure Paperclip board is reachable and SOF identities resolve cleanly.
    let _sof_route = rt.block_on(client.resolve_route("SOF"))?;

    struct ActiveItem {
        branch: String,
        issue: Option<String>,
        head: Option<String>,
        authorized_head: Option<String>,
    }
    let mut wave_stmt = conn.prepare(
        "SELECT branch, issue, head, authorized_head FROM waves WHERE state = 'active'",
    )?;
    let active_waves: Vec<ActiveItem> = wave_stmt
        .query_map([], |row| {
            Ok(ActiveItem {
                branch: row.get(0)?,
                issue: row.get(1)?,
                head: row.get(2)?,
                authorized_head: row.get(3)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let mut cycle_stmt = conn.prepare(
        "SELECT branch, issue, head, authorized_head FROM cycle_runs WHERE state = 'active'",
    )?;
    let active_cycles: Vec<ActiveItem> = cycle_stmt
        .query_map([], |row| {
            Ok(ActiveItem {
                branch: row.get(0)?,
                issue: row.get(1)?,
                head: row.get(2)?,
                authorized_head: row.get(3)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut transitioned = 0usize;
    for ActiveItem {
        branch,
        issue,
        head,
        authorized_head,
    } in &active_waves
    {
        if let Some(issue_id) = issue {
            let (ticket, _) = rt.block_on(client.get_json(&format!("/api/issues/{issue_id}")))?;
            let status = ticket.get("status").and_then(Value::as_str).unwrap_or("");
            if status == "done"
                && head.is_some()
                && head == authorized_head
            {
                if !dry_run {
                    conn.execute(
                        "UPDATE waves SET state = 'merged' WHERE branch = ?1 AND state = 'active'",
                        [branch],
                    )?;
                }
                transitioned += 1;
            }
        }
    }

    for ActiveItem {
        branch,
        issue,
        head,
        authorized_head,
    } in &active_cycles
    {
        if let Some(issue_id) = issue {
            let (ticket, _) = rt.block_on(client.get_json(&format!("/api/issues/{issue_id}")))?;
            let status = ticket.get("status").and_then(Value::as_str).unwrap_or("");
            if status == "done"
                && head.is_some()
                && head == authorized_head
            {
                if !dry_run {
                    conn.execute(
                        "UPDATE cycle_runs SET state = 'merged' WHERE branch = ?1 AND state = 'active'",
                        [branch],
                    )?;
                }
                transitioned += 1;
            }
        }
    }

    Ok(IntegrationSummary {
        active_waves_checked: active_waves.len(),
        active_cycles_checked: active_cycles.len(),
        transitioned,
    })
}
