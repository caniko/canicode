//! Local, stateless Paperclip deployment policy evaluator library entrypoint.
//!
//! Extracted from `main.rs` so `canicode-server` and CLI subcommands share the
//! exact same pinned-route admission decision logic without credentials or prompts.

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, io, path::Path};

/// Embedded pinned Paperclip route policy (`paperclip-routes.json`).
pub const PINNED_ROUTES_JSON: &str = include_str!("paperclip-routes.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub principals: BTreeMap<String, Principal>,
    pub identities: BTreeMap<String, Option<Identity>>,
    pub qualifications: Vec<Grant>,
    #[cfg(feature = "policy-openai")]
    #[serde(default)]
    pub tasks: BTreeMap<String, Task>,
    pub reservations: BTreeMap<String, usize>,
    pub aging_seconds: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Identity {
    pub adapter: String,
    pub account: String,
    pub auth_scope: String,
    pub permission_model: String,
    pub lifecycle: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Principal {
    pub company_id: String,
    pub projects: Vec<String>,
    pub pool: String,
    pub lane: String,
    pub permissions: String,
    pub signed_work: bool,
}

// A commissioning receipt pins a single agent/project, the installed launcher,
// and its observed account and enforced permissions. It never grants signing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub agent_id: String,
    pub project_id: String,
    pub environment_id: String,
    pub command: String,
    pub identity: Identity,
    pub permissions: String,
    pub receipt: String,
    pub delegate: bool,
    pub effort: Option<String>,
    pub high_receipt: Option<String>,
}

// Only the pinned policy may request a different profile for a specific run.
// Neither the Board description nor a retry outcome is a task grant.
#[cfg(feature = "policy-openai")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Task {
    pub agent_id: String,
    pub project_id: String,
    pub issue_id: String,
    pub effort: String,
    pub justification: crate::policy::openai::review::Review,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub run_id: String,
    pub issue_id: Option<String>,
    pub company_id: String,
    pub agent_id: String,
    pub project_id: String,
    pub environment_id: String,
    pub command: String,
    pub adapter_type: String,
    pub provider: String,
    pub model: String,
    pub options: BTreeMap<String, String>,
    pub mode: String,
    pub queue: Option<Queue>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Queue {
    pub occupied: Vec<Option<String>>,
    pub ready: Vec<Candidate>,
    pub run_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Candidate {
    pub agent_id: String,
    pub run_id: String,
    pub project_id: String,
    pub age_seconds: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Route {
    pub provider: String,
    pub driver: String,
    pub model: String,
    pub option: String,
    pub runtime_mode: String,
    pub sandbox_efforts: Vec<String>,
    pub effort: String,
    pub justified_effort: String,
}

/// Returns the parsed pinned Paperclip route specification.
pub fn pinned_route() -> Result<Route> {
    serde_json::from_str(PINNED_ROUTES_JSON).context("invalid pinned paperclip route table")
}

impl Policy {
    fn identity(&self, name: &str) -> Result<&Identity> {
        self.identities
            .get(name)
            .and_then(Option::as_ref)
            .context("unqualified provider identity")
    }

    pub fn decide(&self, request: &Request) -> Result<Value> {
        let route = pinned_route()?;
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
            use crate::policy::openai::review;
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

/// Evaluates an in-memory [`Policy`] against a [`Request`].
pub fn evaluate_policy(policy: &Policy, request: &Request) -> Result<Value> {
    policy.decide(request)
}

/// Evaluates raw JSON bytes for both policy snapshot and dispatch request.
pub fn evaluate_policy_json(policy_json: &[u8], request_json: &[u8]) -> Result<Value> {
    let policy: Policy = serde_json::from_slice(policy_json)?;
    let request: Request = serde_json::from_slice(request_json)?;
    policy.decide(&request)
}

/// Evaluates a policy file on disk against a JSON request read from `reader`.
pub fn evaluate_reader(path: &Path, reader: impl io::Read) -> Result<Value> {
    let policy: Policy = serde_json::from_slice(&fs::read(path)?)?;
    let request: Request = serde_json::from_reader(reader)?;
    policy.decide(&request)
}

/// CLI entrypoint: evaluates `path` against a JSON request on stdin and prints JSON to stdout.
pub fn evaluate(path: &Path) -> Result<()> {
    let decision = evaluate_reader(path, io::stdin().lock())?;
    println!("{decision}");
    Ok(())
}

#[cfg(test)]
#[path = "paperclip/tests.rs"]
mod tests;

#[cfg(test)]
mod lib_tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn paperclip_lib_exposes_pinned_route_and_reader_evaluation() {
        let route = pinned_route().expect("pinned route parses");
        assert_eq!(route.provider, "ohmypi");
        assert_eq!(route.driver, "ohmypi");
        assert_eq!(route.model, "openai-codex/gpt-6.3-astra");
        assert_eq!(route.runtime_mode, "approval-required");

        let identity = json!({
            "adapter": "omp",
            "account": "acct-1",
            "authScope": "local",
            "permissionModel": "bounded",
            "lifecycle": "stop-proof",
        });
        let policy_json = serde_json::to_vec(&json!({
            "identities": { "omp": identity, "ohmypi": identity },
            "principals": {
                "worker": {
                    "companyId": "org",
                    "projects": ["proj-1"],
                    "pool": "implementation",
                    "lane": "leaf",
                    "permissions": "read_only",
                    "signedWork": false
                }
            },
            "qualifications": [{
                "agentId": "worker",
                "projectId": "proj-1",
                "environmentId": "env-1",
                "command": "bin",
                "identity": identity,
                "permissions": "read_only",
                "receipt": "rcpt-1",
                "delegate": false
            }],
            "reservations": { "implementation": 2, "automation": 1, "review": 1 },
            "agingSeconds": 900
        }))
        .unwrap();
        let request_json = serde_json::to_vec(&json!({
            "runId": "run-1",
            "issueId": "iss-1",
            "companyId": "org",
            "agentId": "worker",
            "projectId": "proj-1",
            "environmentId": "env-1",
            "command": "bin",
            "adapterType": "t3code_local",
            "provider": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "options": { "thinking": "medium" },
            "mode": "standard"
        }))
        .unwrap();

        let from_json = evaluate_policy_json(&policy_json, &request_json).unwrap();
        assert_eq!(from_json["receipt"], "rcpt-1");
        assert_eq!(from_json["ready"], true);

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        fs::write(&path, &policy_json).unwrap();
        let from_reader = evaluate_reader(&path, Cursor::new(&request_json)).unwrap();
        assert_eq!(from_reader, from_json);
    }
}
