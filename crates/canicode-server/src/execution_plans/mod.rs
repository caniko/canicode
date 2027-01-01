#![forbid(unsafe_code)]

//! P5.3 Execution Plans subsystem: `ExecutionPlanRouting`, `ExecutionPlansRepository`, and
//! `ExecutionPlansService` over `traits.rs` and `Storage` with zero T3-chat projection imports.

pub mod convert;
pub mod repository;
pub mod routing;
pub mod service;

pub use repository::{
    ExecutionPlanConflictReason, ExecutionPlansRepoError, ExecutionPlansRepository,
};
pub use routing::{
    CheckBindingsOutput, ExecutionPlanRouting, IsolationProfileDescriptor, PolicyRouteDecision,
    PolicyRouteEvaluator, PolicyRouteRequest, PolicyRouteRole, RoutingCatalogSnapshot,
    RoutingCatalogSource, RoutingError, RoutingModelEntry, RoutingProviderEntry, policy_role_for,
    reasoning_option,
};
pub use service::{
    ExecutionPlansError, ExecutionPlansService, ProjectLookup, ProjectRecord, ProjectWriteLocks,
};

#[cfg(test)]
pub(crate) mod trace_capture {
    use std::sync::{Arc, Mutex};
    use tracing::{Dispatch, Event, Subscriber, dispatcher, field, span};
    use tracing_subscriber::{Layer, layer::Context, prelude::*};

    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<String>>>);

    impl field::Visit for Capture {
        fn record_debug(&mut self, field: &field::Field, value: &dyn std::fmt::Debug) {
            self.0.lock().unwrap().push(format!("{}={value:?}", field.name()));
        }
    }

    impl<S: Subscriber> Layer<S> for Capture {
        fn on_new_span(&self, attrs: &span::Attributes<'_>, _: &span::Id, _: Context<'_, S>) {
            self.0.lock().unwrap().push(attrs.metadata().name().into());
            attrs.record(&mut self.clone());
        }

        fn on_record(&self, _: &span::Id, fields: &span::Record<'_>, _: Context<'_, S>) {
            fields.record(&mut self.clone());
        }

        fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
            event.record(&mut self.clone());
        }
    }

    pub(crate) fn start() -> ((dispatcher::DefaultGuard, Dispatch), Arc<Mutex<Vec<String>>>) {
        // With just one dispatcher, tracing-core caches the first calling thread's
        // interest, including "never" from a parallel test with no subscriber.
        let other = Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let capture = Capture::default();
        let dispatch = Dispatch::new(tracing_subscriber::registry().with(capture.clone()));
        ((dispatcher::set_default(&dispatch), other), capture.0)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use canicode_protocol::execution_plans::{
        BindingCheckResult, CommissioningProfileReport, ExecutionPlanStaleResolutionError,
        ExecutionPlanStaleResolutionReason, ExecutionPlansCheckInput,
        ExecutionPlansCommissioningInput, ExecutionPlansContextInput, ExecutionPlansDeleteInput,
        ExecutionPlansGetInput, ExecutionPlansListInput, ExecutionPlansPrepareInput,
        ExecutionPlansSetDefaultsInput, ModelRoleAssignment, ModelRoleAssignmentSource,
        ModelRolePin, ModelRolePins, ParseDiagnosticCode, PolicyCommissioningReport,
        ThreadBindings,
    };
    use canicode_protocol::p5::{
        BodylessPreflightRequest, CAPABILITY_DECISION_VERSION_V1, CapabilityDecision,
        CapabilityDecisionScope, CapabilityEligibility, CapabilityExposure, CapabilityFreshness,
        CapabilityReadiness,
    };
    use canicode_protocol::primitives::{
        EnvironmentId, ModelRoleId, ModelSelection, PlanThreadId, ProjectId as ProtocolProjectId,
        ProviderDriverKind, ProviderInstanceId, ProviderOptionChoice, ProviderOptionDescriptor,
        ProviderOptionSelection, ProviderOptionSelectionValue, ProviderOptionSelections,
        SelectProviderOptionRole, StrictSingleLineId, TrimmedNonEmptyString,
    };
    use rusqlite::params;
    use tokio::sync::Mutex;

    use super::*;
    use crate::storage::{Storage, StorageConfig};
    use crate::traits::{
        PolicyCommissioningTrait, ProjectId, TraitError, WorkspaceHandle,
    };

    struct MockProjects {
        records: Mutex<BTreeMap<String, ProjectRecord>>,
    }

    #[async_trait]
    impl ProjectLookup for MockProjects {
        async fn get_project(
            &self,
            project_id: &ProtocolProjectId,
        ) -> Result<Option<ProjectRecord>, TraitError> {
            Ok(self.records.lock().await.get(project_id.as_str()).cloned())
        }
    }

    struct MockRoutingCatalog {
        snapshot: Mutex<RoutingCatalogSnapshot>,
    }

    #[async_trait]
    impl RoutingCatalogSource for MockRoutingCatalog {
        async fn load_routing_catalog(
            &self,
            _project_id: &ProjectId,
        ) -> Result<Option<RoutingCatalogSnapshot>, TraitError> {
            Ok(Some(self.snapshot.lock().await.clone()))
        }

        async fn project_default_selection(
            &self,
            _project_id: &ProjectId,
        ) -> Result<Option<ModelSelection>, TraitError> {
            Ok(self.snapshot.lock().await.project_default.clone())
        }
    }

    struct MockRoutePolicy {
        snapshot_id: Mutex<String>,
        requests: Mutex<Vec<PolicyRouteRequest>>,
        sink_write_count: AtomicUsize,
        core_reserve_count: AtomicUsize,
    }

    impl MockRoutePolicy {
        fn new(snapshot: &str) -> Self {
            Self {
                snapshot_id: Mutex::new(snapshot.to_owned()),
                requests: Mutex::new(Vec::new()),
                sink_write_count: AtomicUsize::new(0),
                core_reserve_count: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait]
    impl PolicyRouteEvaluator for MockRoutePolicy {
        async fn evaluate_route(
            &self,
            _project_id: &ProjectId,
            request: PolicyRouteRequest,
        ) -> Result<PolicyRouteDecision, TraitError> {
            self.requests.lock().await.push(request.clone());
            let snap = self.snapshot_id.lock().await.clone();
            let driver = if request.model.starts_with("claude") {
                "claudeAgent"
            } else {
                "ohmypi"
            };
            Ok(PolicyRouteDecision {
                snapshot: snap,
                allowed: true,
                plan_model: request.model,
                plan_driver: driver.to_owned(),
                plan_route: "primary".to_owned(),
            })
        }
    }

    struct MockCommissioning {
        calls: AtomicUsize,
    }

    #[async_trait]
    impl PolicyCommissioningTrait for MockCommissioning {
        async fn commissioning_report(
            &self,
            _project_id: &ProjectId,
            _workspace: &WorkspaceHandle,
        ) -> Result<PolicyCommissioningReport, TraitError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(PolicyCommissioningReport {
                policy_pack_id: Some("openai-astra-sol".to_owned()),
                enabled: true,
                commissioned: true,
                routing_mode: Some("enabled".to_owned()),
                model_slug_mismatches: Vec::new(),
                read_only_profile: CommissioningProfileReport {
                    available: true,
                    model: Some("openai-codex/gpt-6.3-astra".to_owned()),
                    efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                    reason: None,
                },
                scoped_profile: CommissioningProfileReport {
                    available: true,
                    model: Some("openai-codex/gpt-6.3-astra".to_owned()),
                    efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                    reason: None,
                },
            })
        }

        async fn evaluate_preflight(
            &self,
            _request: BodylessPreflightRequest,
        ) -> Result<CapabilityDecision, TraitError> {
            Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: StrictSingleLineId::new("delegate_task").unwrap(),
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Eligible,
                readiness: CapabilityReadiness::Ready,
                reason: None,
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope: CapabilityDecisionScope::Live,
            })
        }
    }

    fn select_desc(id: &str, values: &[&str]) -> ProviderOptionDescriptor {
        ProviderOptionDescriptor::Select {
            id: TrimmedNonEmptyString::new(id).unwrap(),
            label: TrimmedNonEmptyString::new(id).unwrap(),
            description: None,
            options: values
                .iter()
                .map(|v| ProviderOptionChoice {
                    id: TrimmedNonEmptyString::new(*v).unwrap(),
                    label: TrimmedNonEmptyString::new(*v).unwrap(),
                    description: None,
                    is_default: None,
                })
                .collect(),
            current_value: values.first().map(|v| TrimmedNonEmptyString::new(*v).unwrap()),
            prompt_injected_values: None,
            role: Some(SelectProviderOptionRole::Reasoning),
        }
    }

    fn sample_catalog(policy_required: bool) -> RoutingCatalogSnapshot {
        RoutingCatalogSnapshot {
            policy_required,
            managed_reviews: true,
            project_default: Some(ModelSelection {
                instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                model: TrimmedNonEmptyString::new("openai-codex/gpt-6.3-astra").unwrap(),
                options: Some(
                    ProviderOptionSelections(vec![ProviderOptionSelection {
                        id: TrimmedNonEmptyString::new("thinking").unwrap(),
                        value: ProviderOptionSelectionValue::String(TrimmedNonEmptyString::new("high").unwrap()),
                    }]),
                ),
            }),
            providers: vec![
                RoutingProviderEntry {
                    instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                    driver: ProviderDriverKind::new("ohmypi").unwrap(),
                    enabled: true,
                    installed: true,
                    available: true,
                    authenticated: true,
                    models: vec![RoutingModelEntry {
                        slug: "openai-codex/gpt-6.3-astra".to_owned(),
                        option_descriptors: vec![
                            select_desc("effort", &["high"]),
                            select_desc("thinking", &["auto", "medium", "high", "xhigh"]),
                        ],
                    }],
                    hidden_models: BTreeSet::new(),
                    scoped_profile: Some(IsolationProfileDescriptor {
                        model: "openai-codex/gpt-6.3-astra".to_owned(),
                        efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                        reviewer_efforts: Some(vec!["high".to_owned(), "xhigh".to_owned()]),
                        read_only_disabled: false,
                        existing_worktree: true,
                        supplied_only_v1: true,
                    }),
                    read_only_profile: None,
                    supplied_only_v1_grants: BTreeMap::from([(
                        "openai-codex/gpt-6.3-astra".to_owned(),
                        vec!["high".to_owned(), "xhigh".to_owned()],
                    )]),
                },
                RoutingProviderEntry {
                    instance_id: ProviderInstanceId::new("claude").unwrap(),
                    driver: ProviderDriverKind::new("claudeAgent").unwrap(),
                    enabled: true,
                    installed: true,
                    available: true,
                    authenticated: true,
                    models: vec![RoutingModelEntry {
                        slug: "claude-opus-4-6".to_owned(),
                        option_descriptors: vec![
                            select_desc("thinking", &["high"]),
                            select_desc("effort", &["medium", "high", "max"]),
                        ],
                    }],
                    hidden_models: BTreeSet::new(),
                    scoped_profile: None,
                    read_only_profile: None,
                    supplied_only_v1_grants: BTreeMap::new(),
                },
            ],
        }
    }

    fn valid_plan_markdown(canary_owned_file: &str, canary_body: &str) -> String {
        let dash = canicode_plan::PLAN_DASH;
        let header = canicode_plan::WAVE_MAP_HEADER;
        format!(
            "# P5 Test Plan\n\
## Section A {dash} Wave Map\n\
{header}\n\
| T1 | 0 / None | 1 | 20000 | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] |\n\
| FINAL | 1 / T1 | 1 | 20000 | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] |\n\
\n\
## Section C {dash} Micro threads\n\
**Thread 1: Implement feature**\n\
- **Wave/Depends On:** 0 / None\n\
- **Run Thread With:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] {dash} Core implementation\n\
- **Review Subagent Model:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] {dash} Adversarial verification\n\
- **Owned Files:** {canary_owned_file}\n\
- **Est. Peak Context:** 20000\n\
```text\n\
Objective: {canary_body}.\n\
Files to Edit/Create: {canary_owned_file}\n\
Read-Only Reference Files & Symbols: None\n\
Acceptance Criteria: Unit tests pass.\n\
Verification Commands: cargo test\n\
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.\n\
Deliverables: Handoff Manifest (at most 250 words).\n\
End-of-Cycle Review: One fresh-context reviewer configured to run openai-codex/gpt-6.3-astra xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.\n\
```\n\
\n\
## Section E {dash} Final gate\n\
**Final Thread: Verify integration**\n\
- **Wave/Depends On:** 1 / T1\n\
- **Run Thread With:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] {dash} Final verification\n\
- **Review Subagent Model:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] {dash} Adversarial final check\n\
- **Owned Files:** crates/final_gate.rs\n\
- **Est. Peak Context:** 20000\n\
```text\n\
Objective: Final gate verification.\n\
Files to Edit/Create: crates/final_gate.rs\n\
Read-Only Reference Files & Symbols: {canary_owned_file}\n\
Acceptance Criteria: All tests pass.\n\
Verification Commands: cargo test\n\
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.\n\
Deliverables: Handoff Manifest (at most 250 words).\n\
End-of-Cycle Review: One fresh-context reviewer configured to run openai-codex/gpt-6.3-astra xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.\n\
```\n"
        )
    }

    #[tokio::test]
    async fn routing_exact_option_ids_rejects_auto_and_sets_isolated_read_only_for_reviewers() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = ExecutionPlansRepository::new(storage);
        let catalog = Arc::new(MockRoutingCatalog {
            snapshot: Mutex::new(sample_catalog(true)),
        });
        let policy = Arc::new(MockRoutePolicy::new("snap-v1"));
        let routing = ExecutionPlanRouting::new(catalog, repo, Some(policy.clone()));
        let pid = ProtocolProjectId::new("proj-1").unwrap();

        let ctx = routing.build_routing_context(&pid).await.unwrap();
        let omp_entry = ctx
            .catalog
            .iter()
            .find(|m| m.instance_id.as_str() == "ohmypi")
            .unwrap();
        assert_eq!(omp_entry.option_id.as_ref().unwrap().as_str(), "thinking");
        // "auto" MUST be filtered out under policy-governed ohmypi.
        let omp_efforts: Vec<&str> = omp_entry
            .efforts
            .as_ref()
            .unwrap()
            .iter()
            .map(|e| e.as_str())
            .collect();
        assert!(!omp_efforts.contains(&"auto"));

        let claude_entry = ctx
            .catalog
            .iter()
            .find(|m| m.instance_id.as_str() == "claude")
            .unwrap();
        assert_eq!(claude_entry.option_id.as_ref().unwrap().as_str(), "effort");

        // Verify reviewer calls pass isolated_read_only = true and run calls pass false.
        let reqs = policy.requests.lock().await.clone();
        assert!(reqs.iter().any(|r| r.role == PolicyRouteRole::Reviewer && r.isolated_read_only));
        assert!(reqs.iter().all(|r| (r.role == PolicyRouteRole::Reviewer) == r.isolated_read_only));

        // Explicit "auto" binding on policy-governed ohmypi MUST be rejected.
        let auto_binding = BindingCheckResult {
            thread_id: PlanThreadId::new("T1").unwrap(),
            run: ModelRoleAssignment {
                role: ModelRoleId::new("worker_standard").unwrap(),
                source: ModelRoleAssignmentSource::Thread,
                selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                    model: TrimmedNonEmptyString::new("openai-codex/gpt-6.3-astra").unwrap(),
                    options: Some(
                        ProviderOptionSelections(vec![ProviderOptionSelection {
                            id: TrimmedNonEmptyString::new("thinking").unwrap(),
                            value: ProviderOptionSelectionValue::String(TrimmedNonEmptyString::new("auto").unwrap()),
                        }]),
                    ),
                },
                effort: TrimmedNonEmptyString::new("auto").unwrap(),
                fresh_context: true,
            },
            review: ModelRoleAssignment {
                role: ModelRoleId::new("reviewer_standard").unwrap(),
                source: ModelRoleAssignmentSource::Thread,
                selection: ModelSelection {
                    instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                    model: TrimmedNonEmptyString::new("openai-codex/gpt-6.3-astra").unwrap(),
                    options: Some(
                        ProviderOptionSelections(vec![ProviderOptionSelection {
                            id: TrimmedNonEmptyString::new("thinking").unwrap(),
                            value: ProviderOptionSelectionValue::String(TrimmedNonEmptyString::new("high").unwrap()),
                        }]),
                    ),
                },
                effort: TrimmedNonEmptyString::new("high").unwrap(),
                fresh_context: true,
            },
        };
        let checked = routing.check_bindings(&pid, &[auto_binding]).await.unwrap();
        assert!(checked.results.is_empty());
        assert!(checked.diagnostics.iter().any(|d| {
            d.code == ParseDiagnosticCode::Policy && d.message.contains("explicit thinking tier")
        }));
    }

    #[tokio::test]
    async fn service_size_bounds_stale_errors_run_delete_guard_zero_sink_writes_and_span_redaction() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = ExecutionPlansRepository::new(storage.clone());
        let pid = ProtocolProjectId::new("proj-1").unwrap();
        let projects = Arc::new(MockProjects {
            records: Mutex::new(BTreeMap::from([(
                "proj-1".to_owned(),
                ProjectRecord {
                    project_id: pid.clone(),
                    workspace_root: PathBuf::from("/workspace/repo"),
                    deleted_at: None,
                },
            )])),
        });
        let catalog = Arc::new(MockRoutingCatalog {
            snapshot: Mutex::new(sample_catalog(true)),
        });
        let policy = Arc::new(MockRoutePolicy::new("snap-v1"));
        let routing = Arc::new(ExecutionPlanRouting::new(
            catalog,
            repo.clone(),
            Some(policy.clone()),
        ));
        let commissioning = Arc::new(MockCommissioning {
            calls: AtomicUsize::new(0),
        });
        let service = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects,
            repo.clone(),
            routing,
            commissioning.clone(),
        );

        let (_trace_guard, trace_log) = trace_capture::start();

        let canary_path = "crates/secret_owned_canary_file.rs";
        let canary_markdown = "CANARY_SECRET_PLAN_BODY_98765";
        let source = valid_plan_markdown(canary_path, canary_markdown);

        // 1. context & commissioning
        let ctx_res = service
            .context(ExecutionPlansContextInput {
                project_id: pid.clone(),
            })
            .await
            .unwrap();
        assert_eq!(ctx_res.routing.roles_revision, 0);
        let comm = service
            .commissioning(ExecutionPlansCommissioningInput {
                project_id: pid.clone(),
            })
            .await
            .unwrap();
        assert!(comm.commissioned);
        assert_eq!(commissioning.calls.load(Ordering::SeqCst), 1);

        // 2. check
        let checked = service
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: source.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        assert!(checked.graph.is_some());
        assert_eq!(checked.bindings.0.len(), 2);
        assert_eq!(checked.policy_snapshot.as_deref(), Some("snap-v1"));

        // 3. Exact 524,288 vs 524,289 UTF-8 byte boundary check!
        let mut padded_524288 = source.clone();
        padded_524288.push_str(&" ".repeat(524_288 - source.len()));
        assert_eq!(padded_524288.len(), 524_288);
        let ok_524288 = service
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: padded_524288,
                source_thread_id: None,
            })
            .await
            .unwrap();
        assert!(
            !ok_524288
                .diagnostics
                .iter()
                .any(|d| d.code == ParseDiagnosticCode::Limit)
        );

        let mut padded_524289 = source.clone();
        padded_524289.push_str(&" ".repeat(524_289 - source.len()));
        assert_eq!(padded_524289.len(), 524_289);
        let err_524289 = service
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: padded_524289,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("req-too-big").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot.clone(),
                expected_bindings: checked.bindings.clone(),
            })
            .await
            .unwrap();
        assert!(err_524289.plan.is_none());
        assert_eq!(err_524289.diagnostics[0].code, ParseDiagnosticCode::Limit);

        // 4. Stale resolution errors (RolesRevision, PolicySnapshot, Bindings)
        let stale_rev = service
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: source.clone(),
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("req-stale-rev").unwrap(),
                expected_roles_revision: 99,
                expected_policy_snapshot: checked.policy_snapshot.clone(),
                expected_bindings: checked.bindings.clone(),
            })
            .await;
        assert!(matches!(
            stale_rev,
            Err(ExecutionPlansError::StaleResolution(
                ExecutionPlanStaleResolutionError::ExecutionPlanStaleResolutionError {
                    reason: ExecutionPlanStaleResolutionReason::RolesRevision,
                    ..
                }
            ))
        ));

        let stale_pol = service
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: source.clone(),
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("req-stale-pol").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: Some("snap-old".to_owned()),
                expected_bindings: checked.bindings.clone(),
            })
            .await;
        assert!(matches!(
            stale_pol,
            Err(ExecutionPlansError::StaleResolution(
                ExecutionPlanStaleResolutionError::ExecutionPlanStaleResolutionError {
                    reason: ExecutionPlanStaleResolutionReason::PolicySnapshot,
                    ..
                }
            ))
        ));

        let stale_bind = service
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: source.clone(),
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("req-stale-bind").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot.clone(),
                expected_bindings: ThreadBindings::default(),
            })
            .await;
        assert!(matches!(
            stale_bind,
            Err(ExecutionPlansError::StaleResolution(
                ExecutionPlanStaleResolutionError::ExecutionPlanStaleResolutionError {
                    reason: ExecutionPlanStaleResolutionReason::Bindings,
                    ..
                }
            ))
        ));

        // 5. Successful prepare, get, list, and ZERO PolicySink writes / CoreSink calls!
        let prepared = service
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: source.clone(),
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("req-ok-1").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot.clone(),
                expected_bindings: checked.bindings.clone(),
            })
            .await
            .unwrap();
        let plan = prepared.plan.unwrap_or_else(|| panic!("prepared plan missing: {:?}", prepared.diagnostics));
        assert_eq!(policy.sink_write_count.load(Ordering::SeqCst), 0);
        assert_eq!(policy.core_reserve_count.load(Ordering::SeqCst), 0);

        let fetched = service
            .get(ExecutionPlansGetInput {
                project_id: pid.clone(),
                plan_id: plan.plan_id.clone(),
            })
            .await
            .unwrap();
        assert_eq!(fetched.plan.as_ref().map(|p| &p.plan_id), Some(&plan.plan_id));

        let listed = service
            .list(ExecutionPlansListInput {
                project_id: pid.clone(),
                cursor: None,
                limit: None,
            })
            .await
            .unwrap();
        assert_eq!(listed.plans.len(), 1);

        // 6. Delete guarded by NOT EXISTS in execution_runs!
        let pid_str = pid.as_str().to_owned();
        let plan_id_str = plan.plan_id.as_str().to_owned();
        storage
            .write_tx(move |tx| -> Result<(), crate::storage::StorageError> {
                tx.execute(
                    "INSERT INTO execution_runs (
                        project_id, run_id, request_id, request_hash, environment_id,
                        prepared_plan_id, base_branch_ref, max_concurrency, status, revision,
                        created_at, updated_at, completed_at
                     ) VALUES (?1, 'run-guard-1', 'req-run-1', 'hash', 'env-1', ?2, 'main', 2, 'running', 0,
                               '2026-12-27T12:00:00Z', '2026-12-27T12:00:00Z', NULL)",
                    params![pid_str, plan_id_str],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let blocked_del = service
            .delete(ExecutionPlansDeleteInput {
                project_id: pid.clone(),
                plan_id: plan.plan_id.clone(),
            })
            .await
            .unwrap();
        assert!(!blocked_del.deleted);

        // Remove the run -> delete now succeeds and tombstones.
        storage
            .write_tx(|tx| -> Result<(), crate::storage::StorageError> {
                tx.execute("DELETE FROM execution_runs WHERE run_id = 'run-guard-1'", [])?;
                Ok(())
            })
            .await
            .unwrap();
        let ok_del = service
            .delete(ExecutionPlansDeleteInput {
                project_id: pid.clone(),
                plan_id: plan.plan_id.clone(),
            })
            .await
            .unwrap();
        assert!(ok_del.deleted);

        // 7. setDefaults CAS + rejecting "auto" under policy
        let auto_defaults = service
            .set_defaults(ExecutionPlansSetDefaultsInput {
                project_id: pid.clone(),
                expected_revision: 0,
                defaults: ModelRolePins(vec![ModelRolePin {
                    role: ModelRoleId::new("worker_standard").unwrap(),
                    pin: (
                        ProviderInstanceId::new("ohmypi").unwrap(),
                        TrimmedNonEmptyString::new("openai-codex/gpt-6.3-astra").unwrap(),
                        TrimmedNonEmptyString::new("auto").unwrap(),
                    ),
                }]),
            })
            .await;
        assert!(matches!(auto_defaults, Err(ExecutionPlansError::Invalid(_))));

        let valid_defaults = service
            .set_defaults(ExecutionPlansSetDefaultsInput {
                project_id: pid.clone(),
                expected_revision: 0,
                defaults: ModelRolePins(vec![ModelRolePin {
                    role: ModelRoleId::new("worker_standard").unwrap(),
                    pin: (
                        ProviderInstanceId::new("ohmypi").unwrap(),
                        TrimmedNonEmptyString::new("openai-codex/gpt-6.3-astra").unwrap(),
                        TrimmedNonEmptyString::new("high").unwrap(),
                    ),
                }]),
            })
            .await
            .unwrap();
        assert_eq!(valid_defaults.roles_revision, 1);

        // 8. Verify method-metrics-only tracing spans NEVER captured raw Markdown or owned file paths!
        let joined = trace_log.lock().unwrap().join("\n");
        assert!(joined.contains("executionPlans.context"));
        assert!(joined.contains("executionPlans.get"));
        assert!(joined.contains("executionPlans.list"));
        assert!(joined.contains("executionPlans.check"));
        assert!(joined.contains("executionPlans.prepare"));
        assert!(joined.contains("executionPlans.delete"));
        assert!(joined.contains("executionPlans.setDefaults"));
        assert!(joined.contains("executionPlans.commissioning"));
        assert!(
            !joined.contains(canary_markdown),
            "raw plan Markdown leaked into traces: {joined}"
        );
        assert!(
            !joined.contains(canary_path),
            "owned file path leaked into traces: {joined}"
        );
    }

    #[tokio::test]
    async fn saved_auto_pin_hidden_after_enabling_policy() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = ExecutionPlansRepository::new(storage);
        let pid = ProtocolProjectId::new("proj-auto-pin").unwrap();
        let projects = Arc::new(MockProjects {
            records: Mutex::new(BTreeMap::from([(
                pid.as_str().to_owned(),
                ProjectRecord {
                    project_id: pid.clone(),
                    workspace_root: PathBuf::from("/tmp/proj-auto-pin"),
                    deleted_at: None,
                },
            )])),
        });

        let catalog = Arc::new(MockRoutingCatalog {
            snapshot: Mutex::new(sample_catalog(false)),
        });
        let routing = Arc::new(ExecutionPlanRouting::new(
            catalog.clone(),
            repo.clone(),
            Some(Arc::new(MockRoutePolicy::new("snap-v1"))),
        ));
        let service = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects,
            repo,
            routing,
            Arc::new(MockCommissioning {
                calls: AtomicUsize::new(0),
            }),
        );
        service
            .set_defaults(ExecutionPlansSetDefaultsInput {
                project_id: pid.clone(),
                expected_revision: 0,
                defaults: ModelRolePins(vec![ModelRolePin {
                    role: ModelRoleId::new("worker_standard").unwrap(),
                    pin: (
                        ProviderInstanceId::new("ohmypi").unwrap(),
                        TrimmedNonEmptyString::new("openai-codex/gpt-6.3-astra").unwrap(),
                        TrimmedNonEmptyString::new("auto").unwrap(),
                    ),
                }]),
            })
            .await
            .unwrap();

        catalog.snapshot.lock().await.policy_required = true;
        let ctx = service
            .context(ExecutionPlansContextInput {
                project_id: pid,
            })
            .await
            .unwrap();
        let saved_worker = ctx
            .routing
            .defaults
            .0
            .iter()
            .find(|p| p.role.as_str() == "worker_standard");
        assert!(
            saved_worker.is_none(),
            "policy-enabled context must not advertise disallowed saved 'auto' pin: {saved_worker:?}"
        );
        assert!(
            ctx.routing
                .unavailable_roles
                .iter()
                .flatten()
                .any(|r| r.role.as_str() == "worker_standard" && r.effort.as_str() == "auto"),
            "disallowed saved 'auto' pin must be listed in unavailable_roles"
        );
    }
}
