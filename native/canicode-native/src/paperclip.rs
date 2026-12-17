//! Local, stateless decision for a pinned Paperclip deployment. No credentials or prompts.
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, io, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    principals: BTreeMap<String, Principal>,
    identities: BTreeMap<String, Option<Identity>>,
    qualifications: Vec<Grant>,
    #[cfg(feature = "policy-openai")]
    #[serde(default)]
    tasks: BTreeMap<String, Task>,
    reservations: BTreeMap<String, usize>,
    aging_seconds: u64,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Identity {
    adapter: String,
    account: String,
    auth_scope: String,
    permission_model: String,
    lifecycle: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Principal {
    company_id: String,
    projects: Vec<String>,
    pool: String,
    lane: String,
    permissions: String,
    signed_work: bool,
}

// A commissioning receipt pins a single agent/project, the installed launcher,
// and its observed account and enforced permissions. It never grants signing.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    agent_id: String,
    project_id: String,
    environment_id: String,
    command: String,
    identity: Identity,
    permissions: String,
    receipt: String,
    delegate: bool,
    effort: Option<String>,
    high_receipt: Option<String>,
}

// Only the pinned policy may request a different profile for a specific run.
// Neither the Board description nor a retry outcome is a task grant.
#[cfg(feature = "policy-openai")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Task {
    agent_id: String,
    project_id: String,
    issue_id: String,
    effort: String,
    justification: canicode_native::policy::openai::review::Review,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    run_id: String,
    issue_id: Option<String>,
    company_id: String,
    agent_id: String,
    project_id: String,
    environment_id: String,
    command: String,
    adapter_type: String,
    provider: String,
    model: String,
    options: BTreeMap<String, String>,
    mode: String,
    queue: Option<Queue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Queue {
    occupied: Vec<Option<String>>,
    ready: Vec<Candidate>,
    run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Candidate {
    agent_id: String,
    run_id: String,
    project_id: String,
    age_seconds: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Route {
    provider: String,
    driver: String,
    model: String,
    option: String,
    runtime_mode: String,
    sandbox_efforts: Vec<String>,
    effort: String,
    justified_effort: String,
}

impl Policy {
    fn identity(&self, name: &str) -> Result<&Identity> {
        self.identities
            .get(name)
            .and_then(Option::as_ref)
            .context("unqualified provider identity")
    }

    fn decide(&self, request: &Request) -> Result<Value> {
        let route: Route = serde_json::from_str(include_str!("paperclip-routes.json"))?;
        ensure!(!request.run_id.trim().is_empty(), "missing run identity");
        ensure!(
            route.runtime_mode == "approval-required",
            "unqualified runtime permission ceiling"
        );
        ensure!(
            request.adapter_type == "t3code_local" && request.mode == "standard",
            "unsupported adapter or execution mode"
        );
        ensure!(request.model == route.model, "model not admitted");
        let effort = request
            .options
            .get(&route.option)
            .context("missing effort")?;
        #[cfg(feature = "policy-openai")]
        let task = self.tasks.get(&request.run_id);
        ensure!(request.options.len() == 1, "extra option not admitted");
        ensure!(
            request.provider == route.provider || request.provider == "omp",
            "unknown provider"
        );
        let principal = self
            .principals
            .get(&request.agent_id)
            .context("disabled or unknown principal")?;
        ensure!(
            principal.company_id == request.company_id
                && principal.projects.contains(&request.project_id),
            "project not admitted"
        );
        let identity = self.identity(&route.driver)?;
        ensure!(
            self.identity(&request.provider)? == identity && self.identity("omp")? == identity,
            "adapter, auth, permission or lifecycle identity mismatch"
        );
        ensure!(
            [
                &identity.adapter,
                &identity.account,
                &identity.auth_scope,
                &identity.permission_model,
                &identity.lifecycle
            ]
            .iter()
            .all(|v| !v.trim().is_empty()),
            "missing identity evidence"
        );
        let mut grants = self
            .qualifications
            .iter()
            .filter(|g| g.agent_id == request.agent_id && g.project_id == request.project_id);
        let grant = grants.next().context("project route not commissioned")?;
        // A sandbox receipt commissions one exact effort. Legacy grants retain their
        // original profile and separate, task-specific escalation checks.
        if let Some(commissioned) = &grant.effort {
            ensure!(
                !grant.delegate
                    && route.sandbox_efforts.contains(commissioned)
                    && effort == commissioned,
                "effort or delegation not commissioned for this worker"
            );
            #[cfg(feature = "policy-openai")]
            ensure!(
                task.is_none(),
                "cannot override a commissioned worker effort"
            );
        } else {
            #[cfg(feature = "policy-openai")]
            let requested_high = effort == &route.justified_effort && task.is_some();
            #[cfg(not(feature = "policy-openai"))]
            let requested_high = false;
            ensure!(
                effort == &route.effort || requested_high,
                "effort not admitted by this profile"
            );
        }
        ensure!(
            grants.next().is_none()
                && !grant.receipt.trim().is_empty()
                && grant.identity == *identity
                && grant.environment_id == request.environment_id
                && grant.command == request.command
                && grant.permissions == principal.permissions
                && matches!(principal.permissions.as_str(), "read_only" | "scoped_edit"),
            "ambiguous or mismatched launch grant"
        );
        ensure!(
            matches!(principal.lane.as_str(), "leaf" | "coordinator" | "reviewer")
                && (!grant.delegate || principal.lane == "coordinator")
                && (!principal.signed_work || principal.permissions == "scoped_edit")
                && (principal.lane != "reviewer" || principal.permissions == "read_only"),
            "principal authority mismatch"
        );
        let mut decision = json!({
            "receipt": grant.receipt, "canDelegate": grant.delegate,
            "permissions": principal.permissions, "pool": principal.pool,
            "provider": route.provider,
        });
        #[cfg(feature = "policy-openai")]
        if let Some(task) = task {
            use canicode_native::policy::openai::review;
            ensure!(
                task.agent_id == request.agent_id
                    && task.project_id == request.project_id
                    && !task.issue_id.trim().is_empty()
                    && request.issue_id.as_ref() == Some(&task.issue_id),
                "task grant belongs to another issue, project or principal"
            );
            ensure!(
                task.effort == route.justified_effort
                    && principal.pool == "implementation"
                    && principal.permissions == "scoped_edit"
                    && principal.lane != "reviewer",
                "only implementation high is supported; isolated extraction and review are not commissioned"
            );
            let receipt = grant
                .high_receipt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != grant.receipt.trim())
                .context("missing separate high qualification")?;
            ensure!(
                review::assess(&task.justification)? && task.justification.findings.is_empty(),
                "high requires task-specific material risk and checks, not a previous review"
            );
            decision["task"] =
                json!({"options": { (route.option): task.effort }, "receipt": receipt});
            decision["canDelegate"] = json!(false);
        }
        let ready = match &request.queue {
            None => true,
            Some(queue) => {
                ensure!(queue.run_id == request.run_id, "queue run changed");
                self.can_reserve(queue, request)?
            }
        };
        decision["ready"] = json!(ready);
        Ok(decision)
    }

    // Run under the environment row lock. Quarantines without a known owner
    // consume capacity too. A waiting run never displaces a running one.
    fn can_reserve(&self, queue: &Queue, request: &Request) -> Result<bool> {
        ensure!(
            self.aging_seconds > 0
                && self.reservations.len() == 3
                && self.reservations.get("implementation") == Some(&2)
                && self.reservations.get("automation") == Some(&1)
                && self.reservations.get("review") == Some(&1),
            "invalid capacity policy"
        );
        let free = 4usize.saturating_sub(queue.occupied.len());
        if free == 0 {
            return Ok(false);
        }
        let mut remaining = self.reservations.clone();
        for id in queue.occupied.iter().flatten() {
            if let Some(count) = self
                .principals
                .get(id)
                .and_then(|p| remaining.get_mut(&p.pool))
            {
                *count = count.saturating_sub(1);
            }
        }
        let mut waiting = Vec::new();
        for job in &queue.ready {
            if job.run_id == queue.run_id {
                ensure!(
                    job.agent_id == request.agent_id && job.project_id == request.project_id,
                    "queue binding changed"
                );
            }
            let Some(p) = self.principals.get(&job.agent_id) else {
                continue;
            };
            if p.projects.contains(&job.project_id)
                && self.qualifications.iter().any(|g| {
                    g.agent_id == job.agent_id
                        && g.project_id == job.project_id
                        && g.environment_id == request.environment_id
                })
            {
                waiting.push((job, &p.pool));
            }
        }
        for _ in 0..free {
            // One reservation bonus; older borrowers eventually outrank new arrivals.
            let Some((index, _)) = waiting.iter().enumerate().max_by_key(|(_, (job, pool))| {
                let bonus = if remaining.get(*pool).copied().unwrap_or(0) > 0 {
                    self.aging_seconds
                } else {
                    0
                };
                (
                    job.age_seconds.saturating_add(bonus),
                    std::cmp::Reverse(&job.run_id),
                )
            }) else {
                break;
            };
            let (job, pool) = waiting.swap_remove(index);
            let count = remaining.get_mut(pool).context("unknown pool")?;
            *count = count.saturating_sub(1);
            if job.run_id == queue.run_id {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

pub(super) fn evaluate(path: &Path) -> Result<()> {
    let policy: Policy = serde_json::from_slice(&fs::read(path)?)?;
    let request: Request = serde_json::from_reader(io::stdin().lock())?;
    println!("{}", policy.decide(&request)?);
    Ok(())
}

#[cfg(test)]
mod tests;
