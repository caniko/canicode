use super::*;
use crate::execution_runs::schema;
use crate::storage::StorageConfig;
use canicode_protocol::execution_plans::{BudgetConfig, ExternalGateKind, RepoAccessMode, ReviewPolicy};
use serde_json::json;
use wire::{ExternalGateStatus, PhaseRuntimeStatus, ReviewVerdict, VerificationCommandRecord};

const START: &str = "2026-01-01T00:00:00.000Z";
const STOP: &str = "2026-01-01T00:01:00.000Z";

fn start() -> CreateRunAtomicInput {
    let role = json!({
        "role": "worker", "source": "plan", "effort": "high", "freshContext": true,
        "selection": {"instanceId": "codex", "model": "model"}
    });
    let thread = |id: &str| json!({
        "id": id, "displayLabel": id, "title": id, "kind": "micro", "section": "B",
        "dependsOn": [], "ownedFiles": [], "readOnlyRefs": [], "estPeakContext": 100,
        "runWhy": "implement", "reviewWhy": "verify", "prompt": "work", "run": role, "review": role
    });
    let compiled = serde_json::from_value(json!({
        "version": 1, "environmentId": "local", "projectId": "project", "title": "Run",
        "budget": BudgetConfig::DEFAULT, "reviewPolicy": ReviewPolicy::v1(), "handoffMaxWords": 250,
        "threads": [thread("T1"), thread("T2")], "edges": [], "waves": [["T1", "T2"]],
        "criticalPath": ["T1"], "maxParallelism": 2, "initialFrontier": ["T1", "T2"],
        "rolesRevision": 1, "policySnapshot": null
    })).unwrap();
    CreateRunAtomicInput {
        project_id: ProjectId::new("project").unwrap(),
        run_id: ExecutionRunId::new("run").unwrap(),
        request_id: TrimmedNonEmptyString::new("request").unwrap(),
        request_hash: "hash".into(),
        environment_id: EnvironmentId::new("local").unwrap(),
        prepared_plan_id: TrimmedNonEmptyString::new("plan").unwrap(),
        base_branch_ref: GitRefName::new("main").unwrap(),
        max_concurrency: ExecutionMaxConcurrency::new(2).unwrap(),
        compiled,
        root_sha: GitCommitSha::new("a".repeat(40)).unwrap(),
        workspace_root: CanonicalAbsPath::new("/app").unwrap(),
        created_at: IsoDateTime::new(START).unwrap(),
    }
}

fn bindings() -> RunBindings {
    RunBindings {
        repositories: vec![
            RepositoryBinding {
                repo_id: "app".into(),
                workspace_root: "/app".into(),
                base_revision: Some("main".into()),
                access: RepoAccessMode::ReadWrite,
            },
            RepositoryBinding {
                repo_id: "lib".into(),
                workspace_root: "/lib".into(),
                base_revision: None,
                access: RepoAccessMode::ReadOnly,
            },
        ],
        root_shas: BTreeMap::from([
            ("app".into(), GitCommitSha::new("a".repeat(40)).unwrap()),
            ("lib".into(), GitCommitSha::new("b".repeat(64)).unwrap()),
        ]),
        declared_phases: vec![DeclaredPhase {
            phase_id: "build".into(),
            ordinal: 1,
            label: "Build".into(),
            thread_ids: vec!["T1".into(), "T2".into()],
        }],
        external_gates: vec![ExternalGateSpec {
            gate_id: "legal's signoff".into(),
            label: "Legal".into(),
            kind: ExternalGateKind::HumanLegal,
            human_only: true,
            required_by_threads: vec!["T2".into()],
        }],
    }
}

async fn create(config: StorageConfig) -> (ExecutionRunsRepository, ExecutionRun) {
    let repo = ExecutionRunsRepository::new(Storage::open(config).unwrap());
    let created = repo.create_run_with_inputs(start(), bindings()).await.unwrap();
    (repo, created.run)
}

fn changes(run: &ExecutionRun) -> TransitionMutations {
    TransitionMutations {
        project_id: run.project_id.clone(),
        run_id: run.id.clone(),
        next_status: ExecutionRunStatus::Running,
        changed_nodes: vec![],
        phase_states: vec![],
        approval_receipts: vec![],
        receipt_invalidations: vec![],
        external_gates: vec![],
        updated_at: IsoDateTime::new(STOP).unwrap(),
        completed_at: None,
        audit_events: vec![],
    }
}

fn receipt(id: &str) -> ApprovalReceipt {
    ApprovalReceipt {
        receipt_id: id.into(),
        thread_id: "T1".into(),
        plan_revision: "plan-1".into(),
        worker_attempt: 2,
        review_cycle: 1,
        repo_candidate_shas: BTreeMap::from([("app".into(), "c".repeat(40))]),
        diff_digest: "sha256:digest".into(),
        verification_records: vec![VerificationCommandRecord {
            command: "cargo test".into(),
            exit_code: 0,
            output_digest: "sha256:output".into(),
            stdout_tail: "passed".into(),
            stderr_tail: String::new(),
            duration_ms: 75,
        }],
        reviewer_identity: "reviewer".into(),
        reviewer_model: "model".into(),
        reasoning_effort: "high".into(),
        verdict: ReviewVerdict::Approved,
        issued_at: START.into(),
        valid: true,
        invalidated_reason: None,
    }
}

fn halt(run: &ExecutionRun) -> TransitionMutations {
    let mut transition = changes(run);
    transition.next_status = ExecutionRunStatus::Failed;
    transition.completed_at = Some(transition.updated_at.clone());
    let mut node = pending_node_state(PlanThreadId::new("T1").unwrap());
    node.status = ExecutionNodeStatus::Failed;
    let approval = receipt("a");
    transition.changed_nodes.push(wire::ExecutionRunNodeState {
        node,
        repo_worktrees: BTreeMap::from([("app".into(), "/work/app".into())]),
        repo_candidate_shas: approval.repo_candidate_shas.clone(),
        verification_records: approval.verification_records.clone(),
    });
    transition.phase_states.push(PhaseRuntimeState {
        phase_id: "build".into(),
        ordinal: 1,
        status: PhaseRuntimeStatus::HaltedUnconfirmedStop,
        approved_threads: 0,
        total_threads: 2,
        halted_by_thread: Some("T1".into()),
        halt_reason: Some("worker failed".into()),
        unconfirmed_stop_threads: vec!["T2".into()],
    });
    transition.approval_receipts.push(approval);
    transition.external_gates.push(ExternalGateResolution {
        gate_id: "legal's signoff".into(),
        status: ExternalGateStatus::Satisfied,
        resolved_by: "legal@example.org".into(),
        actor_kind: "human".into(),
        evidence_ref: Some("ticket:17".into()),
        note: Some("approved; it's signed".into()),
        resolved_at: STOP.into(),
    });
    transition.audit_events.push(("phase.halted".into(), json!({})));
    transition
}

async fn snapshot(repo: &ExecutionRunsRepository, run: &ExecutionRun) -> wire::ExecutionRun {
    repo.get_run_snapshot(&run.project_id, &run.id).await.unwrap().unwrap()
}

#[tokio::test]
async fn concurrent_cas_has_one_winner_and_no_losing_writes() {
    let (repo, run) = create(StorageConfig::in_memory()).await;
    let left = halt(&run);
    let mut right = left.clone();
    right.approval_receipts = vec![receipt("b")];
    right.external_gates[0].status = ExternalGateStatus::Revoked;
    right.phase_states[0].halt_reason = Some("different failure".into());
    let (a, b) = tokio::join!(repo.commit_transition(0, left), repo.commit_transition(0, right));
    let (winner, loser) = if a.is_ok() { (a, b) } else { (b, a) };
    let delta = winner.unwrap();
    assert!(matches!(
        loser,
        Err(ExecutionRunsRepoError::Conflict(ExecutionRunConflictReason::Revision))
    ));
    let current = snapshot(&repo, &run).await;
    assert_eq!(current.revision, 1);
    assert_eq!(current.approval_receipts, delta.approval_receipts);
    assert_eq!(current.external_gates, delta.external_gates);
    assert_eq!(current.phase_states, delta.phase_states);
    assert_eq!(repo.list_audit_events(&run.id).await.unwrap().len(), 2);
    let ReplayResult::Deltas(events) = repo.read_revisions_since(&run.id, 0).await.unwrap() else {
        panic!("expected one retained delta")
    };
    assert_eq!(events, [delta]);
}

#[tokio::test]
async fn rejected_gate_and_late_audit_error_roll_back_the_entire_transition() {
    let (repo, run) = create(StorageConfig::in_memory()).await;
    let initial = snapshot(&repo, &run).await;
    assert_eq!(initial.phase_states[0].status, PhaseRuntimeStatus::Pending);
    assert!(initial.external_gates.is_empty());
    let mut rejected = halt(&run);
    rejected.external_gates[0].actor_kind = "agent".into();
    assert!(matches!(repo.commit_transition(0, rejected).await,
        Err(ExecutionRunsRepoError::Conflict(ExecutionRunConflictReason::Gate))));
    assert_eq!(snapshot(&repo, &run).await, initial);
    repo.storage.write(|conn| {
        conn.execute_batch("CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON execution_run_events
                            BEGIN SELECT RAISE(ABORT, 'audit failure'); END;")?;
        Ok::<_, StorageError>(())
    }).await.unwrap();
    assert!(matches!(repo.commit_transition(0, halt(&run)).await,
        Err(ExecutionRunsRepoError::Sqlite(_))));
    assert_eq!(snapshot(&repo, &run).await, initial);
    assert_eq!(repo.list_audit_events(&run.id).await.unwrap().len(), 1);
    let revisions = repo.storage.read(|conn| {
        Ok::<_, StorageError>(conn.query_row("SELECT count(*) FROM execution_run_revisions", [],
            |row| row.get::<_, i64>(0))?)
    }).await.unwrap();
    assert_eq!(revisions, 0);
}

#[tokio::test]
async fn reopen_restores_barrier_inputs_human_resolution_and_invalidation_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("runs.sqlite");
    let (repo, run) = create(StorageConfig::file(&path)).await;
    let inputs = repo.get_stored_inputs(&run.id).await.unwrap().unwrap();
    let expected = bindings();
    assert_eq!(inputs.root_shas, expected.root_shas);
    assert_eq!(inputs.record.compiled.repositories, expected.repositories);
    assert_eq!(inputs.record.compiled.external_gates, expected.external_gates);
    assert_eq!(inputs.record.compiled.declared_phases, expected.declared_phases);
    let mut issue = changes(&run);
    issue.approval_receipts.push(receipt("old"));
    let first = repo.commit_transition(0, issue).await.unwrap();
    let mut failed = halt(&run);
    failed.receipt_invalidations.push(ReceiptInvalidation {
        receipt_id: "old".into(), reason: "candidate changed".into(),
    });
    let second = repo.commit_transition(1, failed.clone()).await.unwrap();
    let mut invalid = receipt("old");
    invalid.valid = false;
    invalid.invalidated_reason = Some("candidate changed".into());
    assert_eq!(second.approval_receipts, [receipt("a"), invalid]);
    assert!(repo.has_pending_stop(&run.id).await.unwrap());
    assert_eq!(repo.list_runs_needing_recovery().await.unwrap(), [(run.project_id.clone(), run.id.clone())]);
    let mut repeat = changes(&run);
    repeat.receipt_invalidations = failed.receipt_invalidations;
    assert!(matches!(repo.commit_transition(2, repeat).await,
        Err(ExecutionRunsRepoError::Conflict(ExecutionRunConflictReason::Receipt))));
    let before = snapshot(&repo, &run).await;
    assert_eq!(before.status, ExecutionRunStatus::Failed);
    assert_eq!(before.phase_states, failed.phase_states);
    assert_eq!(before.external_gates, failed.external_gates);
    assert_eq!(before.approval_receipts, second.approval_receipts);
    assert_eq!(before.nodes[&PlanThreadId::new("T1").unwrap()], failed.changed_nodes[0]);
    drop(repo);

    let reader = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    verify_startup_schema(&reader);
    drop(reader);
    let mut conn = Connection::open(&path).unwrap();
    schema::bootstrap(&mut conn).unwrap();
    verify_startup_schema(&conn);
    assert_eq!(load_inputs(&conn, run.id.clone()).unwrap().unwrap(), inputs);
    let invalidated_at: String = conn.query_row(
        "SELECT invalidated_at FROM run_ext_approval_receipts WHERE receipt_id = 'old'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(invalidated_at, STOP);
    let ReplayResult::Deltas(events) = replay(&conn, &run.id, 0).unwrap() else { panic!() };
    assert_eq!(events[0].approval_receipts, [receipt("old")]);
    assert_eq!(events, [first, second]);
    conn.execute("DELETE FROM execution_run_revisions WHERE revision = 1", []).unwrap();
    let ReplayResult::SnapshotRequired {
        earliest_available_revision, current_revision, full_snapshot,
    } = replay(&conn, &run.id, 0).unwrap() else { panic!() };
    assert_eq!((earliest_available_revision, current_revision), (2, 2));
    assert_eq!(full_snapshot, before);
}

#[tokio::test]
async fn confirmed_stop_keeps_failed_barrier_and_replay_detects_internal_and_empty_history() {
    let (repo, run) = create(StorageConfig::in_memory()).await;
    let failed = halt(&run);
    let mut confirmed = failed.clone();
    confirmed.phase_states[0].status = PhaseRuntimeStatus::Halted;
    confirmed.phase_states[0].unconfirmed_stop_threads.clear();
    confirmed.approval_receipts.clear();
    confirmed.external_gates[0].status = ExternalGateStatus::Revoked;
    confirmed.audit_events.clear();
    repo.commit_transition(0, failed).await.unwrap();
    let delta = repo.commit_transition(1, confirmed.clone()).await.unwrap();
    assert!(delta.changed_nodes.is_empty());
    assert_eq!(delta.phase_states, confirmed.phase_states);
    assert_eq!(delta.external_gates, confirmed.external_gates);
    assert!(!repo.has_pending_stop(&run.id).await.unwrap());
    assert!(repo.list_runs_needing_recovery().await.unwrap().is_empty());
    let last = repo.commit_transition(2, confirmed).await.unwrap();
    assert!(last.phase_states.is_empty() && last.external_gates.is_empty());
    let current = snapshot(&repo, &run).await;
    assert_eq!(current.phase_states[0].status, PhaseRuntimeStatus::Halted);
    assert_eq!(current.external_gates[0].status, ExternalGateStatus::Revoked);
    assert!(matches!(repo.read_revisions_since(&run.id, u64::MAX).await,
        Err(ExecutionRunsRepoError::FutureRevision { requested: u64::MAX, current: 3 })));
    for (sql, earliest) in [
        ("DELETE FROM execution_run_revisions WHERE revision = 2", 1),
        ("DELETE FROM execution_run_revisions", 4),
    ] {
        repo.storage.write(move |conn| {
            conn.execute(sql, [])?;
            Ok::<_, StorageError>(())
        }).await.unwrap();
        let ReplayResult::SnapshotRequired {
            earliest_available_revision, current_revision, full_snapshot,
        } = repo.read_revisions_since(&run.id, 0).await.unwrap() else { panic!() };
        assert_eq!((earliest_available_revision, current_revision), (earliest, 3));
        assert_eq!(full_snapshot, current);
        let ReplayResult::Deltas(events) = repo.read_revisions_since(&run.id, 3).await.unwrap() else { panic!() };
        assert!(events.is_empty());
        if earliest == 1 {
            let ReplayResult::Deltas(events) = repo.read_revisions_since(&run.id, 2).await.unwrap() else { panic!() };
            assert_eq!(events, [last.clone()]);
        }
    }
}

#[tokio::test]
async fn start_retry_reads_extended_nodes_and_p5_cannot_overwrite_their_evidence() {
    let (repo, run) = create(StorageConfig::in_memory()).await;
    repo.commit_transition(0, halt(&run)).await.unwrap();
    let before = snapshot(&repo, &run).await;
    let retry = repo.create_run_with_inputs(start(), bindings()).await.unwrap();
    assert!(!retry.created);
    assert_eq!(retry.run.revision, 1);
    let id = PlanThreadId::new("T1").unwrap();
    assert_eq!(retry.run.nodes[&id], before.nodes[&id].node);
    let legacy = RevisionTransitionInput {
        project_id: run.project_id.clone(),
        run_id: run.id.clone(),
        expected_revision: 1,
        next_status: ExecutionRunStatus::Running,
        changed_nodes: vec![pending_node_state(id)],
        updated_at: IsoDateTime::new(STOP).unwrap(),
        completed_at: None,
        audit_events: vec![],
    };
    assert!(matches!(
        repo.apply_revision_transition(legacy).await,
        Err(ExecutionRunsRepoError::Decode(_))
    ));
    assert_eq!(snapshot(&repo, &run).await, before);
}

#[tokio::test]
async fn bootstrap_preserves_existing_single_workspace_inputs_and_deltas() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("statev2.sqlite");
    let repo = ExecutionRunsRepository::new(Storage::open(StorageConfig::file(&path)).unwrap());
    let input = start();
    let run = repo.create_run_idempotent(input.clone()).await.unwrap().run;
    let transition = RevisionTransitionInput {
        project_id: run.project_id.clone(), run_id: run.id.clone(), expected_revision: 0,
        next_status: ExecutionRunStatus::Paused, changed_nodes: vec![],
        updated_at: IsoDateTime::new(STOP).unwrap(), completed_at: None, audit_events: vec![],
    };
    let delta = repo.apply_revision_transition(transition).await.unwrap().delta;
    drop(repo);
    // Reconstruct the unextended v142 database with its original inputs and delta.
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "DROP TABLE run_ext_approval_receipts;
         DROP TABLE run_ext_external_gates;
         DROP TABLE run_ext_inputs;
         DROP TABLE run_ext_phase_states;",
    ).unwrap();
    drop(conn);
    let repo = ExecutionRunsRepository::new(Storage::open(StorageConfig::file(&path)).unwrap());
    let stored = repo.get_stored_inputs(&run.id).await.unwrap().unwrap();
    assert_eq!(stored.record.compiled.plan, input.compiled);
    assert_eq!(stored.record.root_sha, input.root_sha);
    assert!(stored.record.compiled.repositories.is_empty() && stored.root_shas.is_empty());
    let events = repo.read_revision_events(&run.project_id, &run.id, Some(0)).await.unwrap();
    assert_eq!(events.events, [delta]);
    assert_eq!(snapshot(&repo, &run).await.status, ExecutionRunStatus::Paused);
}

fn verify_startup_schema(conn: &Connection) {
    use crate::storage::{
        ClassificationResult, classify_for_rust_startup, read_recorded_migrations,
        read_schema_snapshot, verify_si1_option_b_parity,
    };
    let mut rows = read_schema_snapshot(conn).unwrap();
    let migrations = read_recorded_migrations(conn, &rows).unwrap();
    schema::verify_and_project_v142(&mut rows).unwrap();
    let result = classify_for_rust_startup(&migrations, &rows);
    assert!(matches!(result, ClassificationResult::Accepted(_)), "{result:?}");
    verify_si1_option_b_parity(&rows).unwrap();
}

#[test]
fn startup_hook_rejects_extension_drift_without_masking_base_schema_changes() {
    use crate::storage::{converge_database, read_schema_snapshot, verify_si1_option_b_parity};
    let mut conn = Connection::open_in_memory().unwrap();
    converge_database(&mut conn).unwrap();
    verify_startup_schema(&conn);
    schema::bootstrap(&mut conn).unwrap();
    conn.execute("ALTER TABLE execution_runs ADD COLUMN unexpected TEXT", []).unwrap();
    let mut rows = read_schema_snapshot(&conn).unwrap();
    schema::verify_and_project_v142(&mut rows).unwrap();
    assert!(verify_si1_option_b_parity(&rows).is_err());
    conn.execute("ALTER TABLE run_ext_inputs ADD COLUMN unexpected TEXT", []).unwrap();
    let mut rows = read_schema_snapshot(&conn).unwrap();
    assert!(schema::verify_and_project_v142(&mut rows).is_err());
}
