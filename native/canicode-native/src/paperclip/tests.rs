use super::*;

fn fixture() -> (Policy, Request) {
    let identity = json!({"adapter":"a", "account":"test", "authScope":"local",
        "permissionModel":"bounded", "lifecycle":"stop-proof"});
    let mut policy: Policy = serde_json::from_value(json!({
        "identities":{"omp":identity,"ohmypi":identity}, "qualifications":[],
        "principals":{},"reservations":{"implementation":2,"automation":1,"review":1},"agingSeconds":900
    })).unwrap();
    for (name, lane) in [
        ("automation", "coordinator"),
        ("implementation", "leaf"),
        ("review", "reviewer"),
    ] {
        policy.principals.insert(
            name.into(),
            serde_json::from_value(json!({
                "companyId":"org","projects":["project"],"pool":name,"lane":lane,
                "permissions":"read_only","signedWork":false
            }))
            .unwrap(),
        );
        policy.qualifications.push(serde_json::from_value(json!({
            "agentId":name,"projectId":"project","environmentId":"env","command":"bin",
            "identity":identity,"permissions":"read_only","receipt":"attested","delegate":lane == "coordinator"
        })).unwrap());
    }
    let request = serde_json::from_value(json!({
        "runId":"implementation","issueId":"issue",
        "companyId":"org","agentId":"implementation","projectId":"project","environmentId":"env",
        "command":"bin","adapterType":"t3code_local","provider":"ohmypi","model":"openai-codex/gpt-6.3-astra",
        "options":{"thinking":"medium"},"mode":"standard"
    })).unwrap();
    (policy, request)
}

#[test]
fn alias_needs_identical_identity_and_project_grant() {
    let (mut policy, mut req) = fixture();
    let original = policy.decide(&req).unwrap();
    assert_eq!(original["canDelegate"], false);
    req.provider = "omp".into();
    assert_eq!(policy.decide(&req).unwrap(), original);
    req.project_id = "other".into();
    assert!(policy.decide(&req).is_err());
    req.project_id = "project".into();
    policy
        .identities
        .get_mut("omp")
        .unwrap()
        .as_mut()
        .unwrap()
        .account = "other".into();
    assert!(policy.decide(&req).is_err());
    req.provider = "ohmypi".into();
    assert!(policy.decide(&req).is_err());
}

#[test]
fn grants_never_widen_permissions_or_delegate_a_review() {
    let (mut policy, mut req) = fixture();
    req.agent_id = "automation".into();
    assert_eq!(policy.decide(&req).unwrap()["canDelegate"], true);
    req.agent_id = "review".into();
    let grant = policy.qualifications.last_mut().unwrap();
    grant.delegate = true;
    assert!(policy.decide(&req).is_err());
    let grant = policy.qualifications.last_mut().unwrap();
    grant.delegate = false;
    grant.permissions = "scoped_edit".into();
    assert!(policy.decide(&req).is_err());
    policy.qualifications.clear();
    assert!(policy.decide(&req).is_err());
}

#[test]
fn sandbox_receipts_bind_each_agent_to_one_effort() {
    let (mut policy, mut req) = fixture();
    for (index, agent, expected) in [(0, "automation", "xhigh"), (1, "implementation", "high")] {
        policy.qualifications[index].effort = Some(expected.into());
        policy.qualifications[index].delegate = false;
        req.agent_id = agent.into();
        for effort in ["medium", "high", "xhigh", "max"] {
            req.options.insert("thinking".into(), effort.into());
            assert_eq!(policy.decide(&req).is_ok(), effort == expected);
        }
        policy.qualifications[index].effort = Some("max".into());
        assert!(policy.decide(&req).is_err());
    }
}

#[test]
fn rejects_old_models_extra_options_modes_and_unjustified_effort() {
    let (policy, mut req) = fixture();
    for effort in ["xhigh", "max", "extra", "high", "low", "persistent", "off"] {
        req.options.insert("thinking".into(), effort.into());
        assert!(policy.decide(&req).is_err());
    }
    req.options.insert("thinking".into(), "medium".into());
    for mode in ["fast", "ultrafast", "priority", "persistent", "batch"] {
        req.mode = mode.into();
        assert!(policy.decide(&req).is_err());
    }
    req.mode = "standard".into();
    req.options.insert("serviceTier".into(), "priority".into());
    assert!(policy.decide(&req).is_err());
    req.options.remove("serviceTier");
    for model in [
        "openai-codex/gpt-6.2-sol",
        "openai-codex/gpt-6.2-astra",
        "gemini-4-neon",
        "openai/gpt-6.3-astra",
    ] {
        req.model = model.into();
        assert!(policy.decide(&req).is_err());
    }
}

#[test]
fn capacity_borrows_restores_ages_and_counts_unidentified_holds() {
    let (policy, mut req) = fixture();
    let candidate = |agent: &str, age| Candidate {
        agent_id: agent.into(),
        run_id: agent.into(),
        project_id: "project".into(),
        age_seconds: age,
    };
    req.queue = Some(Queue {
        occupied: vec![
            Some("implementation".into()),
            Some("implementation".into()),
            None,
        ],
        ready: vec![candidate("implementation", 1)],
        run_id: "implementation".into(),
    });
    assert_eq!(policy.decide(&req).unwrap()["ready"], true);
    req.queue
        .as_mut()
        .unwrap()
        .ready
        .push(candidate("review", 0));
    assert_eq!(policy.decide(&req).unwrap()["ready"], false);
    req.queue.as_mut().unwrap().ready[0].age_seconds = 901;
    assert_eq!(policy.decide(&req).unwrap()["ready"], true);
    req.queue.as_mut().unwrap().occupied.push(None);
    assert_eq!(policy.decide(&req).unwrap()["ready"], false);
}

#[cfg(feature = "policy-openai")]
#[test]
fn high_requires_distinct_commissioning_and_task_evidence_at_all_boundaries() {
    let (mut policy, mut req) = fixture();
    let principal = policy.principals.get_mut("implementation").unwrap();
    principal.lane = "coordinator".into();
    principal.permissions = "scoped_edit".into();
    policy.qualifications[1].permissions = "scoped_edit".into();
    policy.qualifications[1].delegate = true;
    let ordinary = policy.decide(&req).unwrap();
    assert!(ordinary.get("task").is_none());
    assert_eq!(ordinary["canDelegate"], true);
    let task: Task = serde_json::from_value(json!({
        "agentId":"implementation","projectId":"project","issueId":"issue","effort":"high",
        "justification":{"revision":"baseline","behavior":["concurrency"],
            "rationale":"two workers can claim the same lease","checks":["concurrent claim test"],
            "limits":"lease transaction only","findings":[]}
    }))
    .unwrap();
    policy.tasks.insert(req.run_id.clone(), task);
    for receipt in [None, Some("attested"), Some(" ")] {
        policy.qualifications[1].high_receipt = receipt.map(String::from);
        assert!(policy.decide(&req).is_err());
    }
    policy.qualifications[1].high_receipt = Some("qualified-high".into());
    let high = policy.decide(&req).unwrap();
    assert_eq!(high["task"]["options"], json!({"thinking":"high"}));
    assert_eq!(high["canDelegate"], false);
    req.options.insert("thinking".into(), "high".into());
    assert_eq!(policy.decide(&req).unwrap(), high);
    policy.qualifications[1].high_receipt = None;
    assert!(policy.decide(&req).is_err());
    policy.qualifications[1].high_receipt = Some("qualified-high".into());
    req.queue = Some(Queue {
        occupied: vec![],
        run_id: req.run_id.clone(),
        ready: vec![Candidate {
            run_id: req.run_id.clone(),
            agent_id: req.agent_id.clone(),
            project_id: req.project_id.clone(),
            age_seconds: 1,
        }],
    });
    assert_eq!(policy.decide(&req).unwrap(), high);
    req.queue.as_mut().unwrap().run_id = "other".into();
    assert!(policy.decide(&req).is_err());
    req.queue = None;
    req.issue_id = Some("other".into());
    assert!(policy.decide(&req).is_err());
    req.issue_id = Some("issue".into());
    req.agent_id = "review".into();
    assert!(policy.decide(&req).is_err());
    req.agent_id = "implementation".into();
    for effort in ["low", "max", "xhigh", "extra", "medium"] {
        policy.tasks.get_mut(&req.run_id).unwrap().effort = effort.into();
        assert!(policy.decide(&req).is_err());
    }
    let task = policy.tasks.get_mut(&req.run_id).unwrap();
    task.effort = "high".into();
    task.justification.checks.clear();
    assert!(policy.decide(&req).is_err());
    req.run_id = "new-run".into();
    assert!(policy.decide(&req).is_err());
    req.options.insert("thinking".into(), "medium".into());
    assert_eq!(policy.decide(&req).unwrap(), ordinary);
}
