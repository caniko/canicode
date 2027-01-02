use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::header::{ACCEPT, HeaderMap, LINK};
use serde_json::Value;
use url::Url;

use super::sanitize_title;
use crate::manifest::{Candidate, GhsaCursor, is_valid_advisory, is_valid_timestamp};

struct Advisory {
    id: String,
    title: String,
    updated_at: String,
}

fn public_entry(entry: &Value) -> Result<Option<Advisory>> {
    match entry.get("state").and_then(Value::as_str) {
        Some("published" | "withdrawn") => {}
        Some(_) => return Ok(None),
        None => bail!("invalid GHSA entry"),
    }
    let invalid = "invalid public GHSA entry";
    let id = entry["ghsa_id"]
        .as_str()
        .filter(|id| is_valid_advisory(id))
        .context(invalid)?;
    let summary = entry["summary"].as_str().context(invalid)?;
    let published = entry["published_at"].as_str().context(invalid)?;
    let update = match &entry["updated_at"] {
        Value::Null => published,
        value => value.as_str().context(invalid)?,
    };
    let updated_at = update
        .parse::<DateTime<Utc>>()
        .context(invalid)?
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    if !is_valid_timestamp(&updated_at) {
        bail!(invalid);
    }
    Ok(Some(Advisory {
        id: id.into(),
        title: sanitize_title(summary),
        updated_at,
    }))
}

// RFC 8288 parameters can contain quoted commas, semicolons and escaped quotes.
fn split_unquoted(input: &str, delimiter: char) -> Result<(&str, &str)> {
    let mut quoted = false;
    let mut escaped = false;
    for (i, c) in input.char_indices() {
        if escaped {
            escaped = false;
        } else if quoted && c == '\\' {
            escaped = true;
        } else if c == '"' {
            quoted = !quoted;
        } else if !quoted && c == delimiter {
            return Ok((&input[..i], &input[i + c.len_utf8()..]));
        }
    }
    if quoted {
        bail!("invalid GHSA pagination link");
    }
    Ok((input, ""))
}

fn next_page(headers: &HeaderMap, current: &Url) -> Result<Option<Url>> {
    let invalid = "invalid GHSA pagination link";
    let mut next = None;
    for header in headers.get_all(LINK) {
        let mut links = header.to_str().context(invalid)?;
        while !links.trim().is_empty() {
            let (target, rest) = links.trim_start().strip_prefix('<')
                .and_then(|s| s.split_once('>')).context(invalid)?;
            let (mut params, tail) = split_unquoted(rest, ',')?;
            links = tail;
            while !params.is_empty() {
                let (param, remaining) = split_unquoted(params, ';')?;
                params = remaining;
                let Some((key, value)) = param.split_once('=') else { continue };
                if key.trim().eq_ignore_ascii_case("rel") && value.trim().trim_matches('"')
                    .split_ascii_whitespace().any(|rel| rel.eq_ignore_ascii_case("next"))
                {
                    if next.is_some() || target.is_empty() {
                        bail!(invalid);
                    }
                    next = Some(current.join(target).context(invalid)?);
                }
            }
        }
    }
    Ok(next)
}

async fn fetch(base: &str, repo: &str, token: Option<&str>) -> Result<Vec<Advisory>> {
    let mut url = Url::parse(&format!(
        "{}/repos/{repo}/security-advisories?sort=updated&direction=asc&per_page=100",
        base.trim_end_matches('/')
    ))?;
    let origin = url.origin();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("canicode-upstream-watch")
        .build()?;
    let mut pages = HashSet::new();
    let mut positions = HashMap::<String, usize>::new();
    let mut entries = Vec::<Advisory>::new();
    loop {
        url.set_fragment(None);
        if url.origin() != origin
            || !url.username().is_empty()
            || url.password().is_some()
            || !pages.insert(url.clone())
        {
            bail!("invalid GHSA pagination link");
        }
        let mut request = client.get(url.clone())
            .header(ACCEPT, "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28");
        if let Some(token) = token.filter(|s| !s.trim().is_empty()) {
            request = request.bearer_auth(token);
        }
        let response = request.send().await.context("GHSA API request failed")?;
        if !response.status().is_success() || response.status() == reqwest::StatusCode::PARTIAL_CONTENT {
            bail!("GHSA API request failed (HTTP {})", response.status().as_u16());
        }
        let next = next_page(response.headers(), &url)?;
        let page: Vec<Value> = response.json().await.context("invalid GHSA API response")?;
        for raw in page {
            let Some(entry) = public_entry(&raw)? else { continue };
            if let Some(&index) = positions.get(&entry.id) {
                if entries[index].updated_at < entry.updated_at {
                    entries[index] = entry;
                }
            } else {
                positions.insert(entry.id.clone(), entries.len());
                entries.push(entry);
            }
        }
        let Some(next) = next else { return Ok(entries) };
        url = next;
    }
}

pub(super) fn collect(
    base: &str,
    repo: &str,
    token: Option<&str>,
    prior: Option<&GhsaCursor>,
) -> Result<(GhsaCursor, Vec<Candidate>)> {
    let entries = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(fetch(base, repo, token))?;
    let boundary = prior.and_then(|c| c.latest_updated_at.as_deref());
    let history_complete = prior.is_some_and(|c| c.history_complete);
    let seen: HashSet<_> = prior.into_iter().flat_map(|c| &c.seen_ids).collect();
    let mut latest = boundary.map(str::to_owned);
    let mut ids = BTreeSet::new();
    let mut candidates = Vec::new();
    for entry in entries {
        // Single-page checkpoints prove delivery at the boundary, not below it.
        if boundary.is_some_and(|ts| {
            (history_complete && entry.updated_at.as_str() < ts)
                || (entry.updated_at == ts && seen.contains(&entry.id))
        }) {
            continue;
        }
        if latest.as_ref().is_none_or(|ts| entry.updated_at > *ts) {
            latest = Some(entry.updated_at.clone());
            ids.clear();
        }
        if latest.as_ref() == Some(&entry.updated_at) {
            ids.insert(entry.id.clone());
        }
        candidates.push(Candidate::SecurityAdvisory {
            candidate_id: format!("v2:{repo}:security_advisory:{}", entry.id),
            repo: repo.into(),
            title: entry.title,
            policy_version: 2,
            advisory_id: entry.id,
            updated_at: entry.updated_at,
            severity: "P0".into(),
            security_review_required: true,
        });
    }
    if latest.as_deref() == boundary {
        ids.extend(seen.into_iter().cloned());
    }
    let cursor = GhsaCursor {
        latest_updated_at: latest,
        seen_ids: ids.into_iter().collect(),
        history_complete: true,
    };
    Ok((cursor, candidates))
}
