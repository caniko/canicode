//! Pure admission over host snapshots. The server EventSink owns reservations and SQL.
use crate::{contracts::canicode_policy::*, policy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

pub fn validate_batch<'a>(
    caller: &Role,
    depth: u32,
    children: impl IntoIterator<Item = (&'a str, &'a Role, &'a WriteScope, Option<&'a str>)>,
) -> Result<(), &'static str> {
    if !matches!((caller, depth), (Role::Main, 0) | (Role::Coordinator, 1)) { return Err("DELEGATION_DENIED"); }
    let mut keys = HashSet::new();
    let mut shared_paths: Vec<(String, &str, Option<&str>)> = vec![];
    let mut scoped_coordinator = None;
    for (key, role, scope, checkout) in children {
        let checkout = checkout.filter(|id| !id.is_empty());
        if key.trim().is_empty() || !keys.insert(key) || keys.len() > 32 { return Err("INVALID_CHILD"); }
        let verifier = *role == Role::Reviewer && scope.isolation == Isolation::ReadOnly;
        if matches!(role, Role::Main) || (depth == 1 && *role != Role::Leaf && !verifier) {
            return Err("DELEGATION_DENIED");
        }
        if *role == Role::Coordinator {
            let scoped = scope.isolation == Isolation::SharedWorkspace
                && scope.paths.iter().all(|p| p.trim_end_matches('/') != ".");
            if scoped_coordinator.replace(scoped).is_some_and(|prior| !prior || !scoped) {
                return Err("DELEGATION_DENIED");
            }
        }
        if scope.paths.len() > 128 || (scope.isolation == Isolation::ReadOnly && !scope.paths.is_empty()) ||
            (scope.isolation == Isolation::SharedWorkspace && scope.paths.is_empty()) { return Err("INVALID_WRITE_SCOPE"); }
        for path in &scope.paths {
            let path = path.trim_end_matches('/');
            if path != "." && (path.len() > 4096 || path.contains(['\\', ':', '\0', '*', '?', '[']) || path.split('/').any(|p| matches!(p, "" | "." | "..") || p.trim() != p)) {
                return Err("INVALID_WRITE_SCOPE");
            }
            if scope.isolation != Isolation::SharedWorkspace {
                continue;
            }
            let canonical = if path == "." { String::new() } else { format!("{}/", path.to_lowercase()) };
            if shared_paths.iter().any(|(other, owner, prior)| {
                *owner != key
                    && !matches!((checkout, *prior), (Some(a), Some(b)) if a != b)
                    && (canonical.starts_with(other) || other.starts_with(&canonical))
            }) {
                return Err("WRITE_SCOPE_CONFLICT");
            }
            shared_paths.push((canonical, key, checkout));
        }
    }
    if keys.is_empty() { return Err("INVALID_CHILD"); }
    Ok(())
}

pub fn validate_rewrite(original: &DelegateRequest, proposal: &DelegateRequest) -> Result<(), &'static str> {
    let mut permitted = original.clone();
    for (child, replacement) in permitted.children.iter_mut().zip(&proposal.children) {
        if matches!(child.target, TargetRequest::Auto) && matches!(replacement.target, TargetRequest::Explicit { grant_ref: None, .. }) {
            child.target = replacement.target.clone();
        }
    }
    if json!(permitted) != json!(proposal) { return Err("UNAUTHORIZED_REWRITE"); }
    Ok(())
}

pub fn review(caller: Role, current: &str, requested: &str, consumed: u32, limit: u32) -> Result<(), &'static str> {
    if caller != Role::Main || current != requested || consumed >= limit.min(1) { return Err("REVIEW_LIMIT_REACHED"); }
    Ok(())
}

pub fn settle(revision: &str, current: &str, passed: bool, gates: impl Iterator<Item = (GateStatus, String)>) -> Result<(), &'static str> {
    if !passed || current != revision || !gates.into_iter().all(|(s, r)| s == GateStatus::Satisfied && r == current) { return Err("PENDING_GATE"); }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Invocation {
    pub call: HookRpcRequest,
    pub snapshots: BTreeMap<String, Value>,
}

fn check_batch(ctx: &HookContext, req: &DelegateRequest, snapshots: &BTreeMap<String, Value>) -> Result<(), &'static str> {
    let state = snapshots.get(&ctx.state_snapshot_ref).ok_or("STALE_SNAPSHOT")?;
    let depth = serde_json::from_value(state["depth"].clone()).map_err(|_| "INVALID_DEPTH")?;
    validate_batch(&ctx.caller_role, depth, req.children.iter().map(|c| {
        let key = c.child_key.as_str();
        (key, &c.role, &c.write_scope, state["checkout_ids"][key].as_str())
    }))?;
    if req.brief.permission_profile_ref != ctx.permission_snapshot_ref { return Err("SCOPE_MISMATCH"); }
    let profiles = snapshots.get(&ctx.capability_snapshot_ref).ok_or("STALE_SNAPSHOT")?;
    for child in &req.children {
        let TargetRequest::Explicit { route_id, effort, grant_ref } = &child.target else { return Err("TARGET_REQUIRED"); };
        let profile: CapabilityProfile = serde_json::from_value(profiles[&child.child_key].clone()).map_err(|_| "CAPABILITY_UNSUPPORTED")?;
        if !profile.available || profile.route_id != *route_id || !profile.allowed_efforts.contains(effort) { return Err("CAPABILITY_UNSUPPORTED"); }
        if !profile.allowed_roles.contains(&child.role) { return Err("ROLE_DENIED"); }
        if (profile.requires_grant || matches!(effort, EffortLevel::Max | EffortLevel::Persistent)) && grant_ref.as_ref().is_none_or(|id| id.trim().is_empty()) {
            return Err("AUTHORIZATION_REQUIRED");
        }
    }
    Ok(())
}

pub async fn invoke(input: Invocation) -> anyhow::Result<Value> {
    let Invocation { call, snapshots } = input;
    let plugin = std::env::var_os("CANICODE_CORE_PLUGIN");
    let configured = std::env::var_os("CANICODE_POLICY_PACK").is_some();
    let implementation = if configured { "builtin" } else if plugin.is_some() { "stdio_rpc" } else { "declarative" };
    let denied = |code: &str| json!({"decision":"deny","code":code,"implementation":implementation,"result":null});
    let hook: Box<dyn PolicyHook> = if configured {
        if plugin.is_some() || std::env::var_os("CANICODE_CORE_RULES").is_some() {
            return Ok(denied("POLICY_CONFLICT"));
        }
        policy::configured(&call, &snapshots)?
    } else if let Some(config) = plugin {
        Box::new(policy::Stdio { approved: serde_json::from_slice(&std::fs::read(config)?)?, snapshots: snapshots.clone() })
    } else {
        let rules = match std::env::var_os("CANICODE_CORE_RULES") {
            Some(path) => serde_json::from_slice::<RuleSet>(&std::fs::read(path)?)?.rules,
            None => Vec::new(),
        };
        Box::new(policy::Declarative { rules, facts: json!(snapshots) })
    };
    let result = match policy::dispatch(hook.as_ref(), &call).await {
        Ok(result) => result,
        Err(e) => return Ok(denied(&e.code)),
    };
    let decision = match &call {
        HookRpcRequest::BeforeDelegateTask { params, .. } => {
            let requested: HookDecision<DelegateRequest> = serde_json::from_value(result.clone())?;
            let (req, decision) = match &requested {
                HookDecision::Deny { code, .. } => return Ok(denied(code)),
                HookDecision::Rewrite { request, .. } => (request, "rewrite"),
                HookDecision::Allow { .. } => (&params.req, "allow"),
            };
            if let Err(code) = check_batch(&params.ctx, req, &snapshots) { return Ok(denied(code)); }
            decision
        }
        HookRpcRequest::BeforeThreadSettle { .. } => if result["decision"] == "allow" { "allow" } else { "block" },
        HookRpcRequest::OnTurnCompleted { .. } => "ack",
        HookRpcRequest::OnVerificationResult { .. } => "follow_up",
    };
    Ok(json!({"decision":decision,"code":result["code"].as_str().unwrap_or(decision),"result":result,"implementation":implementation}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_paths_are_allowed_in_separate_checkouts() {
        let shared = WriteScope {
            isolation: Isolation::SharedWorkspace,
            paths: vec!["src".into()],
        };
        let worktree_root = WriteScope {
            isolation: Isolation::Worktree,
            paths: vec![".".into()],
        };
        let worktree_nested = WriteScope {
            isolation: Isolation::Worktree,
            paths: vec!["src/file.rs".into()],
        };
        assert_eq!(
            validate_batch(
                &Role::Main,
                0,
                [
                    ("shared", &Role::Leaf, &shared, None),
                    ("root", &Role::Leaf, &worktree_root, None),
                    ("nested", &Role::Leaf, &worktree_nested, None),
                ],
            ),
            Ok(())
        );
    }

    #[test]
    fn overlapping_shared_paths_require_distinct_pinned_checkouts() {
        let root = WriteScope { isolation: Isolation::SharedWorkspace, paths: vec!["src".into()] };
        let nested = WriteScope { isolation: Isolation::SharedWorkspace, paths: vec!["SRC/sub".into()] };
        let pair = |scope, checkout| validate_batch(&Role::Main, 0, [
            ("a", &Role::Coordinator, &root, Some("1:2")),
            ("b", &Role::Coordinator, scope, checkout),
        ]);
        for scope in [&root, &nested] {
            assert_eq!(pair(scope, Some("1:3")), Ok(()));
            for checkout in [Some("1:2"), Some(""), None] {
                assert_eq!(pair(scope, checkout), Err("WRITE_SCOPE_CONFLICT"));
            }
        }
    }

    #[test]
    fn scoped_coordinators_can_delegate_only_leaves_and_read_only_verifiers() {
        let a = WriteScope { isolation: Isolation::SharedWorkspace, paths: vec!["sorter".into()] };
        let b = WriteScope { isolation: Isolation::SharedWorkspace, paths: vec!["crates".into()] };
        let root = WriteScope { isolation: Isolation::SharedWorkspace, paths: vec![".".into()] };
        let read = WriteScope { isolation: Isolation::ReadOnly, paths: vec![] };
        let pair = |second| validate_batch(&Role::Main, 0, [
            ("a", &Role::Coordinator, &a, None), ("b", &Role::Coordinator, second, None),
        ]);
        assert_eq!(pair(&b), Ok(()));
        assert_eq!(pair(&root), Err("DELEGATION_DENIED"));
        assert_eq!(pair(&a), Err("WRITE_SCOPE_CONFLICT"));
        let nested = |role, scope| validate_batch(&Role::Coordinator, 1, [("child", role, scope, None)]);
        assert_eq!(nested(&Role::Reviewer, &read), Ok(()));
        assert_eq!(nested(&Role::Reviewer, &b), Err("DELEGATION_DENIED"));
        assert_eq!(nested(&Role::Coordinator, &a), Err("DELEGATION_DENIED"));
    }

    #[test]
    fn worktree_paths_must_still_be_valid() {
        let worktree = WriteScope {
            isolation: Isolation::Worktree,
            paths: vec!["../src".into()],
        };
        assert_eq!(
            validate_batch(&Role::Main, 0, [("child", &Role::Leaf, &worktree, None)]),
            Err("INVALID_WRITE_SCOPE")
        );
    }
}
