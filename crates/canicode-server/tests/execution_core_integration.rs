#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::execution_plans::{BudgetConfig, PreparedPlan, ReviewPolicy};
use canicode_protocol::execution_runs::{
    ExecutionRun, ExternalGateResolution, ExternalGateStatus, PhaseRuntimeStatus as Phase,
    VerificationCommandRecord,
};
use canicode_protocol::p5::{
    ExecutionMaxConcurrency, ExecutionNodeStatus as Node, ExecutionRunStatus as Status,
    ExecutionRunsGetInput, ExecutionRunsResumeInput, ExecutionRunsRetryNodeInput,
    ExecutionRunsStartInput, ObservedTargetV1, TARGET_VERSION_V1, WireEffortLevel,
};
use canicode_protocol::primitives::{
    GitRefName, IsoDateTime, ModelSelection, PlanId, PlanThreadId, ProjectId, ProviderDriverKind,
    ProviderInstanceId, ProviderOptionChoice, ProviderOptionDescriptor, SelectProviderOptionRole,
    StrictSingleLineId, ThreadId, TrimmedNonEmptyString,
};
use canicode_server::cli::TerminalOscStatusSink;
use canicode_server::execution_plans::{
    ExecutionPlanRouting, ExecutionPlansRepository, ProjectLookup, ProjectRecord,
    RoutingCatalogSnapshot, RoutingCatalogSource, RoutingModelEntry, RoutingProviderEntry,
};
use canicode_server::execution_runs::repository::TransitionMutations;
use canicode_server::execution_runs::verification_runner::VerificationRunner;
use canicode_server::execution_runs::{
    BoundReviewWorker, CANICODE_EXECUTION_RUNS_ENV, ExecutionGit, ExecutionRunsService,
    ExecutionWorkerRuntime, GateActor, ReviewCompletion, ReviewRunStatus, ReviewRuntime,
    ReviewSessionLaunch, ReviewTargetSpec, SchedulerError, TraitBackedReviewLifecycle,
    WorkerLaunchRequest, WorkerTurnOutcome, WorkerTurnStatus, execution_runs_v1_enabled,
};
use canicode_server::mcp::{McpFamilyReadinessEvaluator, McpReadinessSnapshot, McpToolkitRegistry};
use canicode_server::orchestration::CoreLedgerSink;
use canicode_server::policy::PolicySink;
use canicode_server::storage::{Storage, StorageConfig};
use canicode_server::traits::{ProjectId as ServerProjectId, TraitError};
use serde_json::json;
use tempfile::TempDir;
use tokio::sync::{Barrier, Notify};

const MODEL: &str = "openai-codex/gpt-6.3-astra";
const REPOS: [&str; 2] = ["app", "lib"];

// Enable the production feature gate without mutating the process environment of parallel tests.
fn exercise(scenario: impl Future<Output = ()>) {
    if !execution_runs_v1_enabled() {
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap(), "--quiet"])
            .env(CANICODE_EXECUTION_RUNS_ENV, "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(30), scenario)
                .await
                .expect("execution did not settle");
        });
}

fn text(value: &str) -> TrimmedNonEmptyString {
    TrimmedNonEmptyString::new(value).unwrap()
}

fn tid(value: &str) -> PlanThreadId {
    PlanThreadId::new(value).unwrap()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Case {
    Siblings { confirm: bool },
    Retry,
    DependencyChain,
    PrelaunchRejected,
    HumanGate,
    MalformedReview,
    FailedCheck,
}

impl Case {
    fn wave_one(self) -> &'static [&'static str] {
        match self {
            Self::Siblings { .. } | Self::DependencyChain => &["T7", "T8", "T9"],
            Self::Retry => &["T8", "T9"],
            Self::HumanGate => &["T12"],
            Self::MalformedReview | Self::FailedCheck | Self::PrelaunchRejected => &["T9"],
        }
    }

    fn command(self) -> &'static str {
        match self {
            Self::FailedCheck => "git rev-parse --verify refs/heads/missing",
            _ => "git rev-parse --verify HEAD",
        }
    }
}

// Only the provider boundary is scripted. Workers write through the scheduler's real
// checkout grants, and verification runs in the registered linked worktree.
struct Runtime {
    root: PathBuf,
    case: Case,
    arrivals: Barrier,
    launches: Mutex<Vec<String>>,
    worktrees: Mutex<BTreeMap<ThreadId, PathBuf>>,
    stopped: Mutex<BTreeSet<ThreadId>>,
    reviews: Mutex<Vec<ThreadId>>,
    reviewing: Notify,
    finish_review: Notify,
}

#[async_trait]
impl ProjectLookup for Runtime {
    async fn get_project(&self, id: &ProjectId) -> Result<Option<ProjectRecord>, TraitError> {
        Ok(Some(ProjectRecord {
            project_id: id.clone(),
            workspace_root: self.root.join("app"),
            deleted_at: None,
        }))
    }
}

#[async_trait]
impl RoutingCatalogSource for Runtime {
    async fn load_routing_catalog(
        &self,
        _: &ServerProjectId,
    ) -> Result<Option<RoutingCatalogSnapshot>, TraitError> {
        let thinking = ProviderOptionDescriptor::Select {
            id: text("thinking"),
            label: text("Thinking"),
            description: None,
            options: ["high", "xhigh"]
                .map(|value| ProviderOptionChoice {
                    id: text(value),
                    label: text(value),
                    description: None,
                    is_default: None,
                })
                .into(),
            current_value: Some(text("high")),
            prompt_injected_values: None,
            role: Some(SelectProviderOptionRole::Reasoning),
        };
        Ok(Some(RoutingCatalogSnapshot {
            policy_required: false,
            managed_reviews: false,
            project_default: None,
            providers: vec![RoutingProviderEntry {
                instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                driver: ProviderDriverKind::new("ohmypi").unwrap(),
                enabled: true,
                installed: true,
                available: true,
                authenticated: true,
                models: vec![RoutingModelEntry {
                    slug: MODEL.into(),
                    option_descriptors: vec![thinking],
                }],
                hidden_models: BTreeSet::new(),
                scoped_profile: None,
                read_only_profile: None,
                supplied_only_v1_grants: BTreeMap::from([(MODEL.into(), vec!["xhigh".into()])]),
            }],
        }))
    }

    async fn project_default_selection(
        &self,
        _: &ServerProjectId,
    ) -> Result<Option<ModelSelection>, TraitError> {
        Ok(None)
    }
}

#[async_trait]
impl ExecutionWorkerRuntime for Runtime {
    async fn run_worker_turn(
        &self,
        req: WorkerLaunchRequest,
    ) -> Result<WorkerTurnOutcome, TraitError> {
        let id = req.plan_thread_id.as_str();
        if self.case == Case::PrelaunchRejected {
            return Err(TraitError::Unauthorized("secondary writable checkout".into()));
        }
        let first = {
            let mut launches = self.launches.lock().unwrap();
            let first = !launches.iter().any(|t| t == id);
            launches.push(id.to_owned());
            first
        };
        for repo in REPOS {
            let tree = Path::new(&req.repo_worktrees[repo]);
            assert_ne!(tree, self.root.join(repo));
            let content = if self.case == Case::DependencyChain && id == "T7" && !first {
                format!("{repo}/replacement\n")
            } else {
                format!("{repo}/{id}\n")
            };
            fs::write(tree.join(id), content).unwrap();
        }
        self.worktrees
            .lock()
            .unwrap()
            .insert(req.runtime_thread_id, req.workspace_root.clone());
        if matches!(self.case, Case::Siblings { .. }) && first {
            self.arrivals.wait().await;
            if id != "T9" {
                return std::future::pending().await;
            }
        }
        let fail = first && id == "T9"
            && matches!(self.case, Case::Retry | Case::DependencyChain | Case::Siblings { .. });
        Ok(WorkerTurnOutcome {
            status: if fail {
                WorkerTurnStatus::Failed
            } else {
                WorkerTurnStatus::Completed
            },
            worktree_path: req.workspace_root,
            tokens_used: 100,
            compaction_warning: false,
            assistant_output: None,
            test_output: String::new(),
            observed_target: Some(ObservedTargetV1 {
                version: TARGET_VERSION_V1,
                provider_instance_id: Some(req.thread.run.selection.instance_id),
                driver_kind: None,
                model: Some(StrictSingleLineId::new(MODEL).unwrap()),
                effort: Some(WireEffortLevel::High),
            }),
        })
    }

    async fn stop_worker(&self, id: &ThreadId) -> Result<(), TraitError> {
        self.stopped.lock().unwrap().insert(id.clone());
        Ok(())
    }

    fn live_turn(&self, _: &ThreadId) -> Option<bool> {
        (self.case == Case::PrelaunchRejected).then_some(false)
    }

    async fn interrupt_and_confirm(&self, id: &ThreadId) -> Result<(), TraitError> {
        self.stop_worker(id).await?;
        if matches!(self.case, Case::Siblings { confirm: false }) {
            return Err(TraitError::Unavailable("exit not confirmed".into()));
        }
        Ok(())
    }

    async fn verification_records(
        &self,
        id: &ThreadId,
    ) -> Result<Vec<VerificationCommandRecord>, TraitError> {
        let tree = self.worktrees.lock().unwrap().remove(id).unwrap();
        VerificationRunner::run_commands(&tree, &[self.case.command().into()], Duration::from_secs(5))
            .await
            .map_err(|e| TraitError::Unavailable(e.to_string()))
    }
}

#[async_trait]
impl ReviewRuntime for Runtime {
    async fn bind(&self, target: &ReviewTargetSpec) -> Result<BoundReviewWorker, TraitError> {
        Ok(BoundReviewWorker {
            reviewer_thread_id: target.reviewer_thread_id.clone(),
            project_id: target.project_id.clone(),
            instance_id: target.model_selection.instance_id.to_string(),
            driver: "ohmypi".into(),
            model: target.model_selection.model.to_string(),
            effort: target.effort.clone(),
            cwd: target.worktree_path.clone(),
            worktree_project_root: Some(self.root.join("app").display().to_string()),
            read_only_enforced: true,
            supports_supplied_only_v1: true,
            writable_mounts: vec![],
        })
    }

    async fn start_fresh_session(&self, session: ReviewSessionLaunch) -> Result<(), TraitError> {
        assert!(session.fresh_context && session.target.require_supplied_only_v1);
        self.reviews
            .lock()
            .unwrap()
            .push(session.target.reviewer_thread_id);
        Ok(())
    }

    async fn await_result(&self, id: &ThreadId) -> Result<ReviewCompletion, TraitError> {
        if self.case == Case::HumanGate && self.reviews.lock().unwrap().len() == 1 {
            self.reviewing.notify_one();
            self.finish_review.notified().await;
        }
        let output = match self.case {
            Case::MalformedReview => r#"{"verdict":"APPROVED","findings":"#,
            _ => r#"{"verdict":"APPROVED","findings":[]}"#,
        };
        Ok(ReviewCompletion {
            status: ReviewRunStatus::Completed,
            evidence_ref: id.to_string(),
            output: Some(output.into()),
        })
    }
}

struct Fixture {
    dir: TempDir,
    runtime: Arc<Runtime>,
}

impl Fixture {
    async fn new(case: Case) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let hooks = root.join("hooks");
        fs::create_dir(&hooks).unwrap();
        for repo in REPOS {
            let path = root.join(repo);
            fs::create_dir(&path).unwrap();
            let git = ExecutionGit::new(&path);
            git.run(["init", "-qb", "main"]).await.unwrap();
            for (key, value) in [
                ("user.name", "Canicode Fixture"),
                ("user.email", "fixture@example.invalid"),
                ("commit.gpgsign", "false"),
                ("core.hooksPath", hooks.to_str().unwrap()),
            ] {
                git.run(["config", "--local", key, value]).await.unwrap();
            }
            fs::write(path.join("base"), repo).unwrap();
            git.run(["add", "base"]).await.unwrap();
            git.run(["commit", "-qm", "base"]).await.unwrap();
        }
        let runtime = Arc::new(Runtime {
            root,
            case,
            arrivals: Barrier::new(case.wave_one().len()),
            launches: Mutex::default(),
            worktrees: Mutex::default(),
            stopped: Mutex::default(),
            reviews: Mutex::default(),
            reviewing: Notify::new(),
            finish_review: Notify::new(),
        });
        Self { dir, runtime }
    }

    fn open(&self) -> ExecutionRunsService {
        let db = self.dir.path().join("statev2.sqlite");
        let storage = Storage::open(StorageConfig::file(db)).unwrap();
        let plans = ExecutionPlansRepository::new(storage.clone());
        let routing = ExecutionPlanRouting::new(self.runtime.clone(), plans.clone(), None);
        let readiness = McpFamilyReadinessEvaluator::new(
            Arc::new(McpToolkitRegistry::new_full()),
            McpReadinessSnapshot::all_ready(),
        );
        let lifecycle = TraitBackedReviewLifecycle::new(
            storage.clone(),
            Arc::new(CoreLedgerSink::new(storage.clone())),
            Arc::new(PolicySink::from_storage(storage).with_family_readiness(Arc::new(readiness))),
        );
        ExecutionRunsService::from_plans(
            plans,
            self.runtime.clone(),
            Arc::new(routing),
            Arc::new(lifecycle),
            self.runtime.clone(),
            self.runtime.clone(),
            Arc::new(TerminalOscStatusSink::stderr(true)),
        )
    }

    // T13 has no DAG predecessors. Only the declared wave barrier can hold it back.
    fn prepared(&self) -> PreparedPlan {
        let case = self.runtime.case;
        let mut source = String::from("# Execution core\n## Repositories\n");
        for repo in REPOS {
            writeln!(source, "- {repo}: `{}`", self.runtime.root.join(repo).display()).unwrap();
        }
        if case == Case::HumanGate {
            source.push_str("## External Gates\n- legal: Consent [human_legal]\n");
        }
        let role = |role: &str, effort: &str| json!({
            "role": role, "source": "plan", "effort": effort, "freshContext": true,
            "selection": {"instanceId": "ohmypi", "model": MODEL, "options": {"thinking": effort}}
        });
        let mut threads = Vec::new();
        let mut ids = Vec::new();
        let mut edges = Vec::new();
        for (wave, members) in [(1, case.wave_one()), (2, &["T13"][..])] {
            writeln!(source, "## Wave {wave}").unwrap();
            for &id in members {
                let owned = REPOS.map(|repo| format!("{repo}:{id}"));
                let prompt = format!(
                    "Objective: Write {id}.\n\
                     Files to Edit/Create: {}\n\
                     Read-Only Reference Files & Symbols: None\n\
                     Verification Commands: {}\n\
                     End-of-Cycle Review: One fresh-context reviewer configured to run {MODEL} xhigh, no inherited history. Max 2 fix cycles; rerun verification.",
                    owned.join(", "),
                    case.command()
                );
                let number = &id[1..];
                let dependency = match (case, id) {
                    (Case::DependencyChain, "T8") => Some("T7"),
                    (Case::DependencyChain, "T9") => Some("T8"),
                    _ => None,
                };
                if let Some(from) = dependency {
                    edges.push(json!({"from": from, "to": id}));
                }
                writeln!(source, "### Thread {number} — Work {id}\n- **Depends On:** {}",
                    dependency.unwrap_or("None")).unwrap();
                writeln!(
                    source,
                    "- **Run Thread With:** [\"ohmypi\",\"{MODEL}\",\"high\"] — Implement\n\
                     - **Review Subagent Model:** [\"ohmypi\",\"{MODEL}\",\"xhigh\"] — Verify"
                )
                .unwrap();
                source.push_str("- **Est. Peak Context:** 10000\n");
                if id == "T12" {
                    source.push_str("- **External Gates:** legal\n");
                }
                writeln!(source, "- **Owned Files:** {}", owned.join(", ")).unwrap();
                writeln!(source, "```text\n{prompt}\n```").unwrap();
                ids.push(id);
                threads.push(json!({
                    "id": id, "displayLabel": id, "title": id, "kind": "micro", "section": "B",
                    "dependsOn": dependency.as_slice(), "ownedFiles": owned, "readOnlyRefs": [], "estPeakContext": 10000,
                    "runWhy": "implement", "reviewWhy": "verify", "prompt": prompt,
                    "run": role("worker", "high"), "review": role("reviewer", "xhigh")
                }));
            }
        }
        let layers = if case == Case::DependencyChain {
            vec![vec!["T7", "T13"], vec!["T8"], vec!["T9"]]
        } else {
            vec![ids]
        };
        PreparedPlan {
            plan_id: PlanId::new("plan").unwrap(),
            created_at: IsoDateTime::new("2026-01-01T00:00:00Z").unwrap(),
            source_thread_id: None,
            source,
            compiled: serde_json::from_value(json!({
                "version": 1, "environmentId": "local", "projectId": "project",
                "title": "Execution core", "budget": BudgetConfig::DEFAULT,
                "reviewPolicy": ReviewPolicy::v1(), "handoffMaxWords": 250,
                "threads": threads, "edges": edges, "waves": layers, "criticalPath": [layers[0][0]],
                "maxParallelism": layers[0].len(), "initialFrontier": layers[0],
                "rolesRevision": 0, "policySnapshot": null
            }))
            .unwrap(),
        }
    }

    async fn start(&self, service: &ExecutionRunsService) -> ExecutionRun {
        let plan = self.prepared();
        let pid = plan.compiled.project_id.clone();
        let storage = service.repository().storage();
        let workspace = self.runtime.root.join("app");
        let tracked = json!([{ "name": "lib", "path": self.runtime.root.join("lib") }]).to_string();
        let project_id = pid.clone();
        storage
            .write(move |conn| -> Result<_, canicode_server::storage::StorageError> {
                conn.execute(
                    "INSERT INTO projection_projects
                        (project_id, title, workspace_root, scripts_json, created_at, updated_at, tracked_folders_json)
                     VALUES (?1, 'App', ?2, '[]', '2026-01-01', '2026-01-01', ?3)
                     ON CONFLICT(project_id) DO NOTHING",
                    [project_id.as_str(), workspace.to_str().unwrap(), &tracked],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        ExecutionPlansRepository::new(storage.clone())
            .insert_prepared_idempotent(pid.clone(), "prepare".into(), "hash".into(), 0, plan)
            .await
            .unwrap();
        let slots = if self.runtime.case == Case::Retry { 1 } else { 4 };
        let run = service
            .start(ExecutionRunsStartInput {
                project_id: pid,
                request_id: text("start"),
                prepared_plan_id: text("plan"),
                base_branch_ref: GitRefName::new("main").unwrap(),
                max_concurrency: ExecutionMaxConcurrency::new(slots).unwrap(),
                expected_roles_revision: 0,
                expected_policy_snapshot: None,
            })
            .await
            .unwrap()
            .run;
        settled(service, &run).await
    }
}

async fn snapshot(service: &ExecutionRunsService, run: &ExecutionRun) -> ExecutionRun {
    service
        .get(ExecutionRunsGetInput {
            project_id: run.project_id.clone(),
            run_id: run.id.clone(),
        })
        .await
        .unwrap()
        .run
        .unwrap()
}

async fn settled(service: &ExecutionRunsService, run: &ExecutionRun) -> ExecutionRun {
    service.wait_for_run_quiescent(&run.id).await;
    snapshot(service, run).await
}

fn retry(run: &ExecutionRun) -> ExecutionRunsRetryNodeInput {
    ExecutionRunsRetryNodeInput {
        project_id: run.project_id.clone(),
        run_id: run.id.clone(),
        expected_revision: run.revision,
        plan_thread_id: tid("T9"),
    }
}

#[test]
fn thread_9_halts_wave_one_interrupts_both_siblings_and_preserves_every_worktree() {
    exercise(async {
        let fx = Fixture::new(Case::Siblings { confirm: true }).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        assert_eq!(run.status, Status::Failed);
        assert_eq!(run.phase_states[0].status, Phase::Halted);
        assert_eq!(run.phase_states[0].halted_by_thread.as_deref(), Some("T9"));
        assert_eq!(run.phase_states[1].status, Phase::Pending);
        assert_eq!(run.nodes[&tid("T13")].node.attempt, 0);
        let siblings = ["T7", "T8"]
            .map(|id| run.nodes[&tid(id)].node.runtime_thread_id.clone().unwrap());
        assert_eq!(*fx.runtime.stopped.lock().unwrap(), BTreeSet::from(siblings));
        let mut paths = BTreeSet::new();
        for &id in fx.runtime.case.wave_one() {
            let state = &run.nodes[&tid(id)];
            assert_eq!(state.node.status, Node::Failed);
            for repo in REPOS {
                let path = Path::new(&state.repo_worktrees[repo]);
                assert!(paths.insert(path));
                assert!(path.join(".git").is_file());
                assert_eq!(fs::read_to_string(path.join(id)).unwrap(), format!("{repo}/{id}\n"));
                assert!(!fx.runtime.root.join(repo).join(id).exists());
            }
        }
    });
}

#[test]
fn unconfirmed_stop_blocks_retry_even_after_reopening_sqlite() {
    exercise(async {
        let fx = Fixture::new(Case::Siblings { confirm: false }).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        assert_eq!(run.phase_states[0].status, Phase::HaltedUnconfirmedStop);
        assert_eq!(run.phase_states[0].unconfirmed_stop_threads, ["T7", "T8"]);
        drop(service);
        let service = fx.open();
        assert_eq!(service.recover_active_runs_on_startup().await.unwrap(), 0);
        assert!(matches!(
            service.retry_node(retry(&run)).await,
            Err(SchedulerError::Failed(_))
        ));
        assert_eq!(settled(&service, &run).await, run);
        assert_eq!(fx.runtime.launches.lock().unwrap().len(), 3);
    });
}

#[test]
fn restart_resume_and_duplicate_start_cannot_skip_halted_wave_one() {
    exercise(async {
        let fx = Fixture::new(Case::Retry).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        assert_eq!(run.phase_states[0].status, Phase::Halted);
        drop(service);
        let service = fx.open();
        assert_eq!(service.recover_active_runs_on_startup().await.unwrap(), 0);
        let resume = ExecutionRunsResumeInput {
            project_id: run.project_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
        };
        assert!(matches!(service.resume(resume).await, Err(SchedulerError::Failed(_))));
        assert_eq!(fx.start(&service).await, run);
        assert_eq!(*fx.runtime.launches.lock().unwrap(), ["T8", "T9"]);
    });
}

#[test]
fn retry_keeps_the_approved_sibling_and_dispatches_wave_two_once() {
    exercise(async {
        let fx = Fixture::new(Case::Retry).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        assert_eq!(run.phase_states[0].approved_threads, 1, "{:?}", run.phase_states);
        let approved = &run.approval_receipts[0];
        assert_eq!(approved.thread_id, "T8");
        assert_eq!(approved.repo_candidate_shas.len(), 2);
        service.retry_node(retry(&run)).await.unwrap();
        let done = settled(&service, &run).await;
        assert_eq!(done.status, Status::Completed, "{:?}", done.phase_states);
        assert_eq!(done.nodes[&tid("T8")], run.nodes[&tid("T8")]);
        assert!(done.approval_receipts.contains(approved));
        assert_eq!(done.nodes[&tid("T9")].node.attempt, 2);
        assert_eq!(*fx.runtime.launches.lock().unwrap(), ["T8", "T9", "T9", "T13"]);
        drop(service);
        canicode_server::audit::audit_database(&fx.dir.path().join("statev2.sqlite")).unwrap();
    });
}

#[test]
fn changed_secondary_candidate_sha_invalidates_the_receipt_durably() {
    exercise(async {
        let fx = Fixture::new(Case::Retry).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        let receipt = &run.approval_receipts[0];
        assert!(receipt.valid);
        let candidate = format!("refs/canicode/exec-runs/{}/candidate/T8", run.id);
        ExecutionGit::new(fx.runtime.root.join("lib"))
            .run(["update-ref", &candidate, "HEAD", &receipt.repo_candidate_shas["lib"]])
            .await
            .unwrap();
        service.retry_node(retry(&run)).await.unwrap();
        drop(service);
        let service = fx.open();
        let stale = snapshot(&service, &run).await;
        assert_eq!(stale.phase_states[0].status, Phase::Halted);
        assert_eq!(stale.phase_states[0].approved_threads, 0);
        assert_eq!(stale.approval_receipts[0].receipt_id, receipt.receipt_id);
        assert!(!stale.approval_receipts[0].valid);
        assert_eq!(stale.nodes[&tid("T8")].node.status, Node::Failed);
        assert_eq!(*fx.runtime.launches.lock().unwrap(), ["T8", "T9"]);
    });
}

#[test]
fn replacing_a_predecessor_requires_downstream_review_on_the_new_base() {
    exercise(async {
        let fx = Fixture::new(Case::DependencyChain).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        assert_eq!(run.phase_states[0].approved_threads, 2, "{:?}", run.phase_states);
        let candidate = format!("refs/canicode/exec-runs/{}/candidate/T7", run.id);
        ExecutionGit::new(fx.runtime.root.join("lib"))
            .run(["update-ref", &candidate, "HEAD"])
            .await
            .unwrap();
        let stale = service.retry_node(retry(&run)).await.unwrap().run;
        assert!(stale.approval_receipts.iter().all(|r| !r.valid));
        assert_eq!(stale.nodes[&tid("T8")].node.status, Node::Failed);
        assert_eq!(stale.phase_states[0].approved_threads, 0);
        drop(service);
        let service = fx.open();
        let mut current = snapshot(&service, &run).await;
        for id in ["T7", "T8"] {
            let mut request = retry(&current);
            request.plan_thread_id = tid(id);
            current = service.retry_node(request).await.unwrap().run;
        }
        let done = settled(&service, &current).await;
        assert_eq!(done.status, Status::Completed, "{:?}", done.phase_states);
        assert_eq!(done.nodes[&tid("T8")].node.attempt, 2);
        for repo in REPOS {
            let tree = Path::new(&done.nodes[&tid("T9")].repo_worktrees[repo]);
            assert_eq!(fs::read_to_string(tree.join("T7")).unwrap(), format!("{repo}/replacement\n"));
        }
    });
}

#[test]
fn prelaunch_rejection_and_legacy_local_halt_do_not_require_provider_exit() {
    exercise(async {
        let fx = Fixture::new(Case::PrelaunchRejected).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        assert_eq!(run.phase_states[0].status, Phase::Halted);
        assert!(run.phase_states[0].unconfirmed_stop_threads.is_empty());
        assert!(fx.runtime.stopped.lock().unwrap().is_empty());
        let mut phase = run.phase_states[0].clone();
        phase.status = Phase::HaltedUnconfirmedStop;
        phase.unconfirmed_stop_threads.push("T9".into());
        let mut failed = run.nodes[&tid("T9")].clone();
        failed.node.runtime_thread_id = None;
        service.repository().commit_transition(run.revision, TransitionMutations {
            project_id: run.project_id.clone(),
            run_id: run.id.clone(),
            next_status: Status::Failed,
            changed_nodes: vec![failed],
            phase_states: vec![phase],
            approval_receipts: vec![],
            receipt_invalidations: vec![],
            external_gates: vec![],
            updated_at: run.updated_at.clone(),
            completed_at: run.completed_at.clone(),
            audit_events: vec![("run.stop_pending".into(), json!({}))],
        }).await.unwrap();
        drop(service);
        let service = fx.open();
        assert_eq!(service.recover_active_runs_on_startup().await.unwrap(), 1);
        let restored = snapshot(&service, &run).await;
        assert_eq!(restored.phase_states[0].status, Phase::Halted);
        service.retry_node(retry(&restored)).await.unwrap();
        assert_eq!(settled(&service, &run).await.nodes[&tid("T9")].node.attempt, 2);
        assert!(fx.runtime.stopped.lock().unwrap().is_empty());
    });
}

#[test]
fn ai_approval_cannot_replace_thread_12_human_gate() {
    exercise(async {
        let fx = Fixture::new(Case::HumanGate).await;
        let service = fx.open();
        let run = fx.start(&service).await;
        let id = tid("T12");
        assert_eq!(run.nodes[&id].node.status, Node::Blocked);
        assert!(fx.runtime.launches.lock().unwrap().is_empty());
        let actor = |kind: &str| GateActor {
            id: "operator".into(),
            actor_kind: kind.into(),
        };
        let approve = |kind: &str, evidence: &str| {
            service.resolve_external_gate(
                &run.id,
                "legal",
                actor(kind),
                Some(evidence.into()),
                None,
            )
        };
        approve("human_operator", "consent").await.unwrap();
        fx.runtime.reviewing.notified().await;
        let reviewing = snapshot(&service, &run).await;
        let revoked = ExternalGateResolution {
            status: ExternalGateStatus::Revoked,
            ..reviewing.external_gates[0].clone()
        };
        let withdrawal = TransitionMutations {
            project_id: run.project_id.clone(),
            run_id: run.id.clone(),
            next_status: Status::Running,
            changed_nodes: vec![],
            phase_states: vec![],
            approval_receipts: vec![],
            receipt_invalidations: vec![],
            external_gates: vec![revoked],
            updated_at: reviewing.updated_at,
            completed_at: None,
            audit_events: vec![],
        };
        service
            .repository()
            .commit_transition(reviewing.revision, withdrawal)
            .await
            .unwrap();
        fx.runtime.finish_review.notify_one();
        let blocked = settled(&service, &run).await;
        assert_eq!(blocked.approval_receipts[0].thread_id, "T12");
        assert!(blocked.approval_receipts[0].valid);
        assert_eq!(blocked.nodes[&id].node.status, Node::Blocked);
        assert_eq!(blocked.phase_states[0].approved_threads, 0);
        assert_eq!(blocked.phase_states[1].status, Phase::Pending);
        assert!(matches!(
            approve("ai_reviewer", "reviewed").await,
            Err(SchedulerError::Invalid(_))
        ));
        assert_eq!(snapshot(&service, &run).await, blocked);
        approve("human_operator", "renewed").await.unwrap();
        let done = settled(&service, &run).await;
        assert_eq!(done.status, Status::Completed);
        assert_eq!(*fx.runtime.launches.lock().unwrap(), ["T12", "T13"]);
        drop(service);
        canicode_server::audit::audit_database(&fx.dir.path().join("statev2.sqlite")).unwrap();
    });
}

async fn rejects_approval(case: Case) {
    let fx = Fixture::new(case).await;
    let service = fx.open();
    let run = fx.start(&service).await;
    let state = &run.nodes[&tid("T9")];
    assert_eq!(fx.runtime.reviews.lock().unwrap().len(), 1, "{:?}", run.phase_states);
    assert_eq!(state.verification_records[0].exit_code != 0, case == Case::FailedCheck);
    assert_eq!(run.status, Status::Failed);
    assert_eq!(run.phase_states[0].status, Phase::Halted);
    assert!(run.approval_receipts.is_empty());
    assert_eq!(state.node.status, Node::Failed);
    assert_eq!(run.nodes[&tid("T13")].node.attempt, 0);
}

#[test]
fn malformed_reviewer_cannot_approve() {
    exercise(rejects_approval(Case::MalformedReview));
}

#[test]
fn failed_verification_overrides_an_approved_verdict() {
    exercise(rejects_approval(Case::FailedCheck));
}
