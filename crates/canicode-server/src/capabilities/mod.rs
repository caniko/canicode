#![forbid(unsafe_code)]

//! P5.1 Capabilities subsystem: side-effect-free `CapabilityResolver`, cursor-paged
//! `orchestrator_capabilities`, per-session freshness invalidation, `tools.list` `predicted` vs
//! `live` projection, bodyless `delegate_task` preflight, live re-resolution on dispatch,
//! verbatim `supplied_only.v1` lifecycle, and invocation/evidence CAS persistence.

pub mod evidence_repo;
pub mod resolver;
pub mod supplied_only;

pub use evidence_repo::{
    CompletionVerificationInput, EvidenceRepoError, InvocationKey, InvocationRepository,
    InvocationScope, ReserveInvocationInput, ReservedAttempt, StartingTransitionInput,
    TerminalCommitInput, verify_completion_evidence,
};
pub use resolver::{
    CANICODE_EXECUTION_RUNS_ENV, CapabilityCatalogSnapshot, CapabilityCatalogSource,
    CapabilityError, CapabilityResolver, DEFAULT_CAPABILITIES_PAGE_LIMIT, DispatchDelegationInput,
    DispatchDelegationResult, MAX_CAPABILITIES_PAGE_LIMIT, ModelCapabilityItem, ModelCatalogEntry,
    ModelOptionSummary, OrchestratorCapabilitiesPage, OrchestratorCapabilitiesQuery,
    OrchestratorFeatures, PreflightEvaluationContext, ProviderCapabilityItem, ProviderCatalogEntry,
    ReadOnlyDelegationGrant, ScopedDelegationGrant, SessionFreshnessStamp, SessionFreshnessTracker,
    SuppliedOnlyDelegationGrant, ToolCapabilityProjection, ToolsListProjection,
    execution_runs_v1_enabled, execution_runs_v1_enabled_from_env,
    verify_linked_worktree_reviewer_compatibility,
};
pub use supplied_only::{
    SuppliedOnlyAdmissionContext, SuppliedOnlyCoordinator, SuppliedOnlyDispatchReceipt,
    SuppliedOnlyError, SuppliedOnlyInferenceCapture, SuppliedOnlyPolicyGate,
    SuppliedOnlyPolicyVerdict, sha256_utf8_hex,
};

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use async_trait::async_trait;
    use canicode_protocol::execution_plans::{CommissioningProfileReport, PolicyCommissioningReport};
    use canicode_protocol::p5::{
        BodylessPreflightRequest, BoundTargetV1, CAPABILITY_DECISION_VERSION_V1,
        CapabilityDecision, CapabilityDecisionScope, CapabilityEligibility, CapabilityExposure,
        CapabilityFreshness, CapabilityReadiness, DelegationIsolation, ExecutionBinding,
        ExecutionEvidenceState, ExecutionOutcome, InvocationScopeKind, ObservedTargetV1,
        PolicyCapabilityEvaluationRequest, PreflightModeLiteral, PreflightTarget,
        RequestedTargetV1, StrictOptionSelection, StrictOptionSelectionValue, StrictTargetOptions,
        SuppliedOnlyDelegationRequest, SuppliedOnlyIsolationLiteral, SuppliedOnlyProfileV1,
        SuppliedOnlyTarget, TARGET_VERSION_V1, WireEffortLevel, WriteScope,
    };
    use canicode_protocol::primitives::{
        CanonicalAbsPath, EnvironmentId, ExecutionRunId, IsoDateTime, PlanThreadId, PositiveInt,
        ProjectId as ProtocolProjectId, ProviderDriverKind, ProviderInstanceId,
        ProviderInteractionMode, RuntimeMode, Sha256Hex, StrictNonEmptyString, StrictSingleLineId,
        ThreadId,
    };
    use tokio::sync::Mutex;

    use super::*;
    use crate::prompts::orchestration_instructions::WorkerProfile;
    use crate::storage::{Storage, StorageConfig};
    use crate::traits::{
        McpFamilyReadiness, McpFamilyReadinessState, PolicyCommissioningTrait,
        PolicyEscalationRecord, PolicyHookAuditRecord, PolicyOutcomeRecord, PolicySinkTrait,
        ProjectId, ProviderCapabilitiesSnapshot, ProviderRuntime, ProviderRuntimeHealth,
        ProviderTurnHandle, ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
    };

    struct MockCatalog {
        snapshot: Mutex<CapabilityCatalogSnapshot>,
    }

    #[async_trait]
    impl CapabilityCatalogSource for MockCatalog {
        async fn snapshot(
            &self,
            _project_id: &ProjectId,
        ) -> Result<CapabilityCatalogSnapshot, TraitError> {
            Ok(self.snapshot.lock().await.clone())
        }
    }

    struct MockPolicy {
        allow: AtomicBool,
        writes: AtomicUsize,
        preflight_calls: AtomicUsize,
    }

    impl MockPolicy {
        fn new(allow: bool) -> Self {
            Self {
                allow: AtomicBool::new(allow),
                writes: AtomicUsize::new(0),
                preflight_calls: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait]
    impl PolicySinkTrait for MockPolicy {
        async fn record_outcome(&self, _outcome: PolicyOutcomeRecord) -> Result<(), TraitError> {
            self.writes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn record_escalation(
            &self,
            _escalation: PolicyEscalationRecord,
        ) -> Result<(), TraitError> {
            self.writes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn record_hook_audit(
            &self,
            _audit: PolicyHookAuditRecord,
        ) -> Result<(), TraitError> {
            self.writes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn evaluate_capability(
            &self,
            request: PolicyCapabilityEvaluationRequest,
        ) -> Result<CapabilityDecision, TraitError> {
            let allowed = self.allow.load(Ordering::SeqCst);
            Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: request.operation,
                exposure: CapabilityExposure::Exposed,
                eligibility: if allowed {
                    CapabilityEligibility::Eligible
                } else {
                    CapabilityEligibility::Ineligible
                },
                readiness: if allowed {
                    CapabilityReadiness::Ready
                } else {
                    CapabilityReadiness::Blocked
                },
                reason: (!allowed)
                    .then(|| StrictNonEmptyString::new("denied by mock policy").unwrap()),
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope: request.scope,
            })
        }
    }

    #[async_trait]
    impl PolicyCommissioningTrait for MockPolicy {
        async fn commissioning_report(
            &self,
            _project_id: &ProjectId,
            _workspace: &WorkspaceHandle,
        ) -> Result<PolicyCommissioningReport, TraitError> {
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
            self.preflight_calls.fetch_add(1, Ordering::SeqCst);
            let allowed = self.allow.load(Ordering::SeqCst);
            Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: StrictSingleLineId::new("delegate_task").unwrap(),
                exposure: CapabilityExposure::Exposed,
                eligibility: if allowed {
                    CapabilityEligibility::Eligible
                } else {
                    CapabilityEligibility::Ineligible
                },
                readiness: if allowed {
                    CapabilityReadiness::Ready
                } else {
                    CapabilityReadiness::Blocked
                },
                reason: (!allowed)
                    .then(|| StrictNonEmptyString::new("commissioning preflight denied").unwrap()),
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope: CapabilityDecisionScope::Live,
            })
        }
    }

    struct MockMcpReadiness;

    #[async_trait]
    impl McpFamilyReadiness for MockMcpReadiness {
        async fn family_readiness(
            &self,
            family: &str,
        ) -> Result<McpFamilyReadinessState, TraitError> {
            Ok(McpFamilyReadinessState {
                family: family.to_owned(),
                ready: true,
                configured_servers: 1,
                healthy_servers: 1,
                reason: None,
            })
        }

        async fn list_families(&self) -> Result<Vec<McpFamilyReadinessState>, TraitError> {
            Ok(vec![McpFamilyReadinessState {
                family: "fleetix".to_owned(),
                ready: true,
                configured_servers: 1,
                healthy_servers: 1,
                reason: None,
            }])
        }
    }

    struct MockRuntime {
        turns_started: Mutex<Vec<ProviderTurnRequest>>,
        fail_start: AtomicBool,
    }

    impl MockRuntime {
        fn new(fail_start: bool) -> Self {
            Self {
                turns_started: Mutex::new(Vec::new()),
                fail_start: AtomicBool::new(fail_start),
            }
        }
    }

    #[async_trait]
    impl ProviderRuntime for MockRuntime {
        fn driver_kind(&self) -> ProviderDriverKind {
            ProviderDriverKind::new("ohmypi").unwrap()
        }

        async fn start_turn(
            &self,
            request: ProviderTurnRequest,
        ) -> Result<ProviderTurnHandle, TraitError> {
            self.turns_started.lock().await.push(request.clone());
            if self.fail_start.load(Ordering::SeqCst) {
                return Err(TraitError::Unavailable("provider startup failed".to_owned()));
            }
            Ok(ProviderTurnHandle {
                run_id: request.run_id,
                provider_session_id: "sess-1".to_owned(),
                provider_turn_id: Some("turn-1".to_owned()),
            })
        }

        async fn interrupt_turn(&self, _run_id: &RunId) -> Result<(), TraitError> {
            Ok(())
        }

        async fn capabilities(
            &self,
            _workspace: &WorkspaceHandle,
        ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
            Ok(ProviderCapabilitiesSnapshot {
                driver: ProviderDriverKind::new("ohmypi").unwrap(),
                models: vec!["openai-codex/gpt-6.3-astra".to_owned()],
                supports_read_only_scope: true,
                supports_supplied_only: true,
                metadata: Default::default(),
            })
        }

        async fn health(&self) -> Result<ProviderRuntimeHealth, TraitError> {
            Ok(ProviderRuntimeHealth {
                available: true,
                version: Some("1.0".to_owned()),
                diagnostic: None,
            })
        }
    }

    struct StaticSuppliedOnlyGate {
        verdict: Mutex<SuppliedOnlyPolicyVerdict>,
    }

    #[async_trait]
    impl SuppliedOnlyPolicyGate for StaticSuppliedOnlyGate {
        async fn evaluate_verbatim_policy(
            &self,
            _request: &SuppliedOnlyDelegationRequest,
        ) -> Result<SuppliedOnlyPolicyVerdict, TraitError> {
            Ok(self.verdict.lock().await.clone())
        }
    }

    fn sample_catalog(with_supplied_only: bool) -> CapabilityCatalogSnapshot {
        CapabilityCatalogSnapshot {
            environment_id: EnvironmentId::new("env-local").unwrap(),
            policy_required: true,
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: ProviderInteractionMode::Default,
            providers: vec![ProviderCatalogEntry {
                provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                driver_kind: ProviderDriverKind::new("ohmypi").unwrap(),
                display_name: Some("Oh My Pi".to_owned()),
                enabled: true,
                installed: true,
                available: true,
                authenticated: true,
                models_retained: false,
                orchestration_capable: true,
                supported_runtime_modes: vec![RuntimeMode::ApprovalRequired],
                models: vec![
                    ModelCatalogEntry {
                        slug: "openai-codex/gpt-6.3-astra".to_owned(),
                        label: Some("Astra 6.3".to_owned()),
                        is_legacy: false,
                        is_custom: false,
                        option_descriptors: Vec::new(),
                        read_only_delegation: Some(ReadOnlyDelegationGrant {
                            local_only: true,
                            existing_worktree: true,
                            efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                            default_effort: "high".to_owned(),
                        }),
                        scoped_delegation: Some(ScopedDelegationGrant {
                            local_only: true,
                            efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                            default_effort: "high".to_owned(),
                        }),
                        supplied_only_delegation: with_supplied_only.then(|| {
                            SuppliedOnlyDelegationGrant {
                                profile: SuppliedOnlyProfileV1::V1,
                                efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                                default_effort: "xhigh".to_owned(),
                            }
                        }),
                    },
                    ModelCatalogEntry {
                        slug: "openai-codex/gpt-6.2-sol".to_owned(),
                        label: Some("Sol 6.2".to_owned()),
                        is_legacy: false,
                        is_custom: false,
                        option_descriptors: Vec::new(),
                        read_only_delegation: None,
                        scoped_delegation: None,
                        supplied_only_delegation: None,
                    },
                    ModelCatalogEntry {
                        slug: "antigravity/gemini-4-neon".to_owned(),
                        label: Some("Neon 4".to_owned()),
                        is_legacy: false,
                        is_custom: false,
                        option_descriptors: Vec::new(),
                        read_only_delegation: None,
                        scoped_delegation: None,
                        supplied_only_delegation: None,
                    },
                ],
                hidden_models: BTreeSet::new(),
                favorite_models: BTreeSet::from(["openai-codex/gpt-6.3-astra".to_owned()]),
                delegation_diagnostics: std::collections::BTreeMap::new(),
            }],
            project_workspace_root: None,
            admitted_worktree_roots: Vec::new(),
        }
    }

    fn iso(ts: &str) -> IsoDateTime {
        IsoDateTime::new(ts).unwrap()
    }

    #[test]
    fn execution_runs_v1_flag_is_strictly_one() {
        assert!(execution_runs_v1_enabled_from_env(Some("1")));
        assert!(!execution_runs_v1_enabled_from_env(None));
        assert!(!execution_runs_v1_enabled_from_env(Some("0")));
        assert!(!execution_runs_v1_enabled_from_env(Some("true")));
        assert!(!execution_runs_v1_enabled_from_env(Some(" 1 ")));
    }

    #[tokio::test]
    async fn cursor_paging_and_side_effect_free_preflight() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = InvocationRepository::new(storage);
        let catalog = Arc::new(MockCatalog {
            snapshot: Mutex::new(sample_catalog(true)),
        });
        let policy = Arc::new(MockPolicy::new(true));
        let resolver = CapabilityResolver::new(
            catalog,
            policy.clone(),
            policy.clone(),
            Arc::new(MockMcpReadiness),
        )
        .with_execution_runs_v1_override(true);

        // Cursor paging with limit = 2 across 3 models.
        let p1 = resolver
            .orchestrator_capabilities(OrchestratorCapabilitiesQuery {
                project_id: ProjectId::new("proj-1"),
                worker_profile: WorkerProfile::Interactive,
                search: None,
                cursor: None,
                limit: Some(2),
            })
            .await
            .unwrap();
        assert_eq!(p1.total_models, 3);
        assert_eq!(p1.returned_models, 2);
        assert!(p1.next_cursor.is_some());
        assert!(p1.features.execution_runs_v1);
        // Favorite model comes first.
        assert_eq!(p1.providers[0].models[0].id, "openai-codex/gpt-6.3-astra");

        let p2 = resolver
            .orchestrator_capabilities(OrchestratorCapabilitiesQuery {
                project_id: ProjectId::new("proj-1"),
                worker_profile: WorkerProfile::Interactive,
                search: None,
                cursor: p1.next_cursor.clone(),
                limit: Some(2),
            })
            .await
            .unwrap();
        assert_eq!(p2.returned_models, 1);
        assert!(p2.next_cursor.is_none());

        // Bodyless preflight creates ZERO DB rows, ZERO policy writes, ZERO provider turns.
        let preflight_req = BodylessPreflightRequest {
            mode: PreflightModeLiteral::Preflight,
            target: PreflightTarget {
                provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                driver_kind: None,
                model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
                effort: Some(WireEffortLevel::Xhigh),
                options: None,
                environment_id: None,
                project_id: None,
            },
            isolation: DelegationIsolation::SuppliedOnly,
            write_scope: WriteScope::read_only(),
            worktree_path: None,
        };
        let decision = resolver
            .preflight_delegate_task(
                &preflight_req,
                &PreflightEvaluationContext {
                    project_id: ProjectId::new("proj-1"),
                    worker_profile: WorkerProfile::Interactive,
                    linked_worktree_reviewer_requires_supplied_only: true,
                },
            )
            .await
            .unwrap();
        assert!(decision.is_ready());
        assert_eq!(repo.count_invocations_and_evidence().await.unwrap(), (0, 0));
        assert_eq!(policy.writes.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn per_session_freshness_invalidation_and_predicted_vs_live_tools_list() {
        let catalog = Arc::new(MockCatalog {
            snapshot: Mutex::new(sample_catalog(true)),
        });
        let policy = Arc::new(MockPolicy::new(true));
        let resolver = CapabilityResolver::new(
            catalog,
            policy.clone(),
            policy.clone(),
            Arc::new(MockMcpReadiness),
        )
        .with_execution_runs_v1_override(false);
        let project = ProjectId::new("proj-1");

        // Initial predicted projection is fresh; executionRuns.start disabled when env != 1.
        let pred = resolver
            .project_tools_list(
                "sess-a",
                &project,
                WorkerProfile::Interactive,
                CapabilityDecisionScope::Predicted,
            )
            .await
            .unwrap();
        assert_eq!(pred.freshness, CapabilityFreshness::Fresh);
        assert_eq!(pred.scope, CapabilityDecisionScope::Predicted);
        assert!(!pred.execution_runs_v1);
        let exec_tool = pred
            .tools
            .iter()
            .find(|t| t.tool_name == "executionRuns.start")
            .unwrap();
        assert!(!exec_tool.exposed);
        assert_eq!(exec_tool.decision.exposure, CapabilityExposure::Disabled);

        // Invalidate each of settings, grants, workers, and session and prove predicted degrades to Stale + Blocked.
        let triggers: [&str; 4] = ["settings", "grants", "workers", "session"];
        for trigger in triggers {
            // Re-establish live fresh state first.
            let live = resolver
                .project_tools_list(
                    "sess-a",
                    &project,
                    WorkerProfile::Interactive,
                    CapabilityDecisionScope::Live,
                )
                .await
                .unwrap();
            assert_eq!(live.freshness, CapabilityFreshness::Fresh);
            assert_eq!(live.scope, CapabilityDecisionScope::Live);
            assert!(resolver.freshness().is_session_fresh("sess-a").await);

            match trigger {
                "settings" => {
                    resolver.freshness().invalidate_settings();
                }
                "grants" => {
                    resolver.freshness().invalidate_grants();
                }
                "workers" => {
                    resolver.freshness().invalidate_workers();
                }
                "session" => {
                    resolver.freshness().invalidate_session("sess-a").await;
                }
                _ => unreachable!(),
            }
            assert!(!resolver.freshness().is_session_fresh("sess-a").await);

            let stale = resolver
                .project_tools_list(
                    "sess-a",
                    &project,
                    WorkerProfile::Interactive,
                    CapabilityDecisionScope::Predicted,
                )
                .await
                .unwrap();
            assert_eq!(stale.freshness, CapabilityFreshness::Stale, "trigger {trigger}");
            assert!(
                stale.tools.iter().all(|t| !t.decision.is_ready()),
                "stale predicted projection must never report ready for trigger {trigger}"
            );
        }
        let other_project = resolver.project_tools_list(
            "sess-a", &ProjectId::new("proj-2"), WorkerProfile::Interactive,
            CapabilityDecisionScope::Predicted,
        ).await.unwrap();
        assert_eq!(other_project.freshness, CapabilityFreshness::Fresh);
        assert!(other_project.tools.iter().any(|tool| tool.decision.is_ready()));

        // Constrained worker hides all delegation tools even in live projection.
        let constrained = resolver
            .project_tools_list(
                "sess-constrained",
                &project,
                WorkerProfile::SuppliedOnly,
                CapabilityDecisionScope::Live,
            )
            .await
            .unwrap();
        assert!(constrained.tools.iter().all(|t| !t.exposed));
    }

    #[tokio::test]
    async fn rejects_incompatible_linked_worktree_reviewer_before_launching_workers() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = InvocationRepository::new(storage);
        // Catalog WITHOUT supplied_only.v1 grant.
        let catalog = Arc::new(MockCatalog {
            snapshot: Mutex::new(sample_catalog(false)),
        });
        let policy = Arc::new(MockPolicy::new(true));
        let resolver = CapabilityResolver::new(
            catalog,
            policy.clone(),
            policy.clone(),
            Arc::new(MockMcpReadiness),
        );
        let runtime = MockRuntime::new(false);

        let preflight = BodylessPreflightRequest {
            mode: PreflightModeLiteral::Preflight,
            target: PreflightTarget {
                provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                driver_kind: None,
                model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
                effort: Some(WireEffortLevel::Xhigh),
                options: None,
                environment_id: None,
                project_id: None,
            },
            isolation: DelegationIsolation::ExistingWorktree,
            write_scope: WriteScope::read_only(),
            worktree_path: Some(CanonicalAbsPath::new("/workspace/worktree-ro").unwrap()),
        };

        // Preflight rejects incompatible linked-worktree reviewer lacking supplied_only.v1.
        let decision = resolver
            .preflight_delegate_task(
                &preflight,
                &PreflightEvaluationContext {
                    project_id: ProjectId::new("proj-1"),
                    worker_profile: WorkerProfile::Interactive,
                    linked_worktree_reviewer_requires_supplied_only: true,
                },
            )
            .await
            .unwrap();
        assert!(!decision.is_ready());
        assert_eq!(decision.readiness, CapabilityReadiness::Blocked);

        // Dispatch also re-resolves live, commits denied_preflight, and launches ZERO workers.
        let dispatched = resolver
            .dispatch_with_live_reresolution(
                &repo,
                &runtime,
                DispatchDelegationInput {
                    environment_id: EnvironmentId::new("env-local").unwrap(),
                    project_id: ProtocolProjectId::new("proj-1").unwrap(),
                    workspace: WorkspaceHandle::new(
                        ProjectId::new("proj-1"),
                        PathBuf::from("/workspace/worktree-ro"),
                    ),
                    scope: InvocationScope::Thread {
                        parent_thread_id: StrictSingleLineId::new("thread-1").unwrap(),
                    },
                    request_id: StrictSingleLineId::new("req-reviewer-1").unwrap(),
                    preflight,
                    worker_profile: WorkerProfile::Interactive,
                    linked_worktree_reviewer_requires_supplied_only: true,
                    prompt: "Review diff".to_owned(),
                    child_thread_id: ThreadId::new("child-1").unwrap(),
                    binding: ExecutionBinding::CheckoutReadOnly {
                        checkout: CanonicalAbsPath::new("/workspace/worktree-ro").unwrap(),
                        identity: StrictSingleLineId::new("deadbeef").unwrap(),
                    },
                    bound_target: BoundTargetV1 {
                        version: TARGET_VERSION_V1,
                        provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                        driver_kind: None,
                        model: StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap(),
                        effort: Some(WireEffortLevel::Xhigh),
                        options: None,
                    },
                    now: iso("2026-12-27T12:00:00Z"),
                },
            )
            .await
            .unwrap();
        assert_eq!(
            dispatched.evidence.outcome,
            Some(ExecutionOutcome::DeniedPreflight)
        );
        assert!(dispatched.evidence.child_thread_id.is_none());
        assert!(dispatched.evidence.packet_sha256.is_none());
        assert!(dispatched.turn_handle.is_none());
        assert!(runtime.turns_started.lock().await.is_empty());
    }

    #[tokio::test]
    async fn supplied_only_strict_admission_verbatim_framing_and_three_checkpoint_sha256() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = InvocationRepository::new(storage);
        let catalog = Arc::new(MockCatalog {
            snapshot: Mutex::new(sample_catalog(true)),
        });
        let policy = Arc::new(MockPolicy::new(true));
        let resolver = Arc::new(CapabilityResolver::new(
            catalog.clone(),
            policy.clone(),
            policy.clone(),
            Arc::new(MockMcpReadiness),
        ));
        let gate = Arc::new(StaticSuppliedOnlyGate {
            verdict: Mutex::new(SuppliedOnlyPolicyVerdict::allow_verbatim()),
        });
        let coordinator =
            SuppliedOnlyCoordinator::new(resolver, catalog, gate.clone(), repo.clone());
        let runtime = MockRuntime::new(false);

        let verbatim_packet = "Diff:\n+fn f() -> u32 { 42 }\nEvidence: unit test passed";
        let expected_sha = sha256_utf8_hex(verbatim_packet);

        let base_req = SuppliedOnlyDelegationRequest {
            isolation: SuppliedOnlyIsolationLiteral::SuppliedOnly,
            write_scope: WriteScope::read_only(),
            target: SuppliedOnlyTarget {
                provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
                model: StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap(),
                effort: Some(WireEffortLevel::Xhigh),
                options: Some(StrictTargetOptions(vec![StrictOptionSelection {
                    id: StrictSingleLineId::new("thinking").unwrap(),
                    value: StrictOptionSelectionValue::String(
                        StrictSingleLineId::new("xhigh").unwrap(),
                    ),
                }])),
                environment_id: Some(StrictSingleLineId::new("env-local").unwrap()),
            },
            task: StrictNonEmptyString::new(verbatim_packet).unwrap(),
            client_request_id: StrictSingleLineId::new("req-so-1").unwrap(),
            mode: None,
            timeout_ms: None,
            title: None,
            role: None,
            grant_ref: None,
            child_key: None,
            runtime_mode: None,
            interaction_mode: None,
        };

        let make_ctx = || SuppliedOnlyAdmissionContext {
            local_environment_id: EnvironmentId::new("env-local").unwrap(),
            project_id: ProtocolProjectId::new("proj-1").unwrap(),
            scope: InvocationScope::Thread {
                parent_thread_id: StrictSingleLineId::new("parent-1").unwrap(),
            },
            attachments_count: 0,
            children_count: 0,
            is_resume_or_followup: false,
            existing_child_thread_id: None,
            forwarded_or_remote: false,
            caller_is_nested: false,
            caller_profile: WorkerProfile::Interactive,
            requested_worktree_path: None,
            requested_project_switch: None,
            extra_grant_paths: Vec::new(),
            child_thread_id: ThreadId::new("child-so-1").unwrap(),
            now: iso("2026-12-27T12:10:00Z"),
        };

        // Reject all forbidden admission vectors.
        let mut c = make_ctx();
        c.attachments_count = 1;
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        let mut c = make_ctx();
        c.children_count = 1;
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        let mut c = make_ctx();
        c.is_resume_or_followup = true;
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        let mut c = make_ctx();
        c.forwarded_or_remote = true;
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        let mut c = make_ctx();
        c.caller_is_nested = true;
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        let mut c = make_ctx();
        c.requested_worktree_path = Some("/workspace/wt".to_owned());
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        let mut c = make_ctx();
        c.requested_project_switch = Some(ProtocolProjectId::new("proj-other").unwrap());
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        let mut c = make_ctx();
        c.extra_grant_paths = vec!["crates/a.rs".to_owned()];
        assert!(coordinator.dispatch(&base_req, c, &runtime).await.is_err());

        // Policy prompt mutation (prefix/rewrite/trim/append) MUST be rejected.
        *gate.verdict.lock().await = SuppliedOnlyPolicyVerdict {
            allowed: true,
            proposed_prompt: Some(format!("Role: Reviewer\n{verbatim_packet}")),
            mutated_prompt: false,
            denial_reason: None,
        };
        assert!(coordinator.dispatch(&base_req, make_ctx(), &runtime).await.is_err());
        assert!(runtime.turns_started.lock().await.is_empty());

        // Restore verbatim policy -> succeeds with exact verbatim bytes and zero prefix!
        *gate.verdict.lock().await = SuppliedOnlyPolicyVerdict::allow_verbatim();
        let receipt = coordinator
            .dispatch(&base_req, make_ctx(), &runtime)
            .await
            .unwrap();
        assert_eq!(receipt.packet_sha256, expected_sha);
        assert_eq!(receipt.evidence.state, ExecutionEvidenceState::Running);
        assert_eq!(receipt.evidence.packet_sha256, Some(expected_sha.clone()));

        let turns = runtime.turns_started.lock().await;
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].prompt, verbatim_packet);
        assert!(!turns[0].prompt.contains("<t3_code_"));
        assert!(!turns[0].prompt.contains("Role:"));
        drop(turns);

        // Checkpoint 3: matching observedTarget + matching capture SHA-256 -> VerifiedComplete.
        let matching_observed = ObservedTargetV1 {
            version: TARGET_VERSION_V1,
            provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
            driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
            model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
            effort: Some(WireEffortLevel::Xhigh),
        };
        let verified = coordinator
            .finalize_completion(
                receipt.invocation_id.clone(),
                receipt.evidence.attempt,
                Some(matching_observed),
                Some(SuppliedOnlyInferenceCapture::from_verbatim_utf8(
                    verbatim_packet,
                )),
                iso("2026-12-27T12:11:00Z"),
            )
            .await
            .unwrap();
        assert_eq!(verified.state, ExecutionEvidenceState::Terminal);
        assert_eq!(verified.outcome, Some(ExecutionOutcome::VerifiedComplete));

        // Altered inference capture -> UnverifiedComplete (NEVER VerifiedComplete).
        let mut req2 = base_req.clone();
        req2.client_request_id = StrictSingleLineId::new("req-so-2").unwrap();
        let mut ctx2 = make_ctx();
        ctx2.child_thread_id = ThreadId::new("child-so-2").unwrap();
        let receipt2 = coordinator
            .dispatch(&req2, ctx2, &runtime)
            .await
            .unwrap();
        let unverified = coordinator
            .finalize_completion(
                receipt2.invocation_id,
                receipt2.evidence.attempt,
                Some(ObservedTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                    driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
                    model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
                    effort: Some(WireEffortLevel::Xhigh),
                }),
                Some(SuppliedOnlyInferenceCapture::from_verbatim_utf8(
                    "tampered prompt",
                )),
                iso("2026-12-27T12:12:00Z"),
            )
            .await
            .unwrap();
        assert_eq!(
            unverified.outcome,
            Some(ExecutionOutcome::UnverifiedComplete)
        );
    }

    #[tokio::test]
    async fn all_six_outcomes_observed_target_guard_and_reboot_reconciliation() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = InvocationRepository::new(storage);

        let make_bound = || BoundTargetV1 {
            version: TARGET_VERSION_V1,
            provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
            driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
            model: StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap(),
            effort: Some(WireEffortLevel::Xhigh),
            options: None,
        };
        let make_reserve = |req_id: &str| ReserveInvocationInput {
            environment_id: EnvironmentId::new("env-1").unwrap(),
            project_id: ProtocolProjectId::new("proj-1").unwrap(),
            scope: InvocationScope::Thread {
                parent_thread_id: StrictSingleLineId::new("thread-1").unwrap(),
            },
            request_id: StrictSingleLineId::new(req_id).unwrap(),
            request_hash: Sha256Hex::new("a".repeat(64)).unwrap(),
            requested_target: RequestedTargetV1 {
                version: TARGET_VERSION_V1,
                provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                driver_kind: None,
                model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
                effort: Some(WireEffortLevel::Xhigh),
                options: None,
                environment_id: None,
                project_id: None,
            },
            created_at: iso("2026-12-27T12:00:00Z"),
        };

        // 1. DeniedPreflight
        let r1 = repo.reserve_invocation(make_reserve("o-1")).await.unwrap();
        let e1 = repo
            .commit_terminal(TerminalCommitInput {
                invocation_id: r1.invocation.invocation_id,
                attempt: r1.evidence.attempt,
                allowed_from_states: vec![ExecutionEvidenceState::Pending],
                observed_target: None,
                captured_packet_sha256: None,
                outcome: ExecutionOutcome::DeniedPreflight,
                reason: StrictNonEmptyString::new("denied").ok(),
                completed_at: iso("2026-12-27T12:00:01Z"),
            })
            .await
            .unwrap();
        assert_eq!(e1.outcome, Some(ExecutionOutcome::DeniedPreflight));

        // 2. StartupFailed
        let r2 = repo.reserve_invocation(make_reserve("o-2")).await.unwrap();
        repo.transition_to_starting(StartingTransitionInput {
            invocation_id: r2.invocation.invocation_id.clone(),
            attempt: r2.evidence.attempt,
            child_thread_id: ThreadId::new("c-2").unwrap(),
            binding: ExecutionBinding::Interactive,
            bound_target: make_bound(),
            packet_sha256: None,
            updated_at: iso("2026-12-27T12:00:02Z"),
        })
        .await
        .unwrap();
        let e2 = repo
            .commit_terminal(TerminalCommitInput {
                invocation_id: r2.invocation.invocation_id,
                attempt: r2.evidence.attempt,
                allowed_from_states: vec![ExecutionEvidenceState::Starting],
                observed_target: None,
                captured_packet_sha256: None,
                outcome: ExecutionOutcome::StartupFailed,
                reason: StrictNonEmptyString::new("spawn failed").ok(),
                completed_at: iso("2026-12-27T12:00:03Z"),
            })
            .await
            .unwrap();
        assert_eq!(e2.outcome, Some(ExecutionOutcome::StartupFailed));

        // 3. ExecutionFailed & 4. Cancelled & 5. UnverifiedComplete (missing/conflicting observedTarget) & 6. VerifiedComplete
        for (req, outcome) in [
            ("o-3", ExecutionOutcome::ExecutionFailed),
            ("o-4", ExecutionOutcome::Cancelled),
        ] {
            let r = repo.reserve_invocation(make_reserve(req)).await.unwrap();
            repo.transition_to_starting(StartingTransitionInput {
                invocation_id: r.invocation.invocation_id.clone(),
                attempt: r.evidence.attempt,
                child_thread_id: ThreadId::new(format!("c-{req}")).unwrap(),
                binding: ExecutionBinding::Interactive,
                bound_target: make_bound(),
                packet_sha256: None,
                updated_at: iso("2026-12-27T12:00:02Z"),
            })
            .await
            .unwrap();
            repo.transition_to_running(
                r.invocation.invocation_id.clone(),
                r.evidence.attempt,
                iso("2026-12-27T12:00:03Z"),
            )
            .await
            .unwrap();
            let ev = repo
                .commit_terminal(TerminalCommitInput {
                    invocation_id: r.invocation.invocation_id,
                    attempt: r.evidence.attempt,
                    allowed_from_states: vec![ExecutionEvidenceState::Running],
                    observed_target: None,
                    captured_packet_sha256: None,
                    outcome,
                    reason: StrictNonEmptyString::new("ended").ok(),
                    completed_at: iso("2026-12-27T12:00:04Z"),
                })
                .await
                .unwrap();
            assert_eq!(ev.outcome, Some(outcome));
        }

        // 5a. Missing observedTarget cannot commit VerifiedComplete directly and settles as UnverifiedComplete.
        let r5 = repo.reserve_invocation(make_reserve("o-5")).await.unwrap();
        repo.transition_to_starting(StartingTransitionInput {
            invocation_id: r5.invocation.invocation_id.clone(),
            attempt: r5.evidence.attempt,
            child_thread_id: ThreadId::new("c-5").unwrap(),
            binding: ExecutionBinding::Interactive,
            bound_target: make_bound(),
            packet_sha256: None,
            updated_at: iso("2026-12-27T12:00:02Z"),
        })
        .await
        .unwrap();
        repo.transition_to_running(
            r5.invocation.invocation_id.clone(),
            r5.evidence.attempt,
            iso("2026-12-27T12:00:03Z"),
        )
        .await
        .unwrap();
        let direct_err = repo
            .commit_terminal(TerminalCommitInput {
                invocation_id: r5.invocation.invocation_id.clone(),
                attempt: r5.evidence.attempt,
                allowed_from_states: vec![ExecutionEvidenceState::Running],
                observed_target: None,
                captured_packet_sha256: None,
                outcome: ExecutionOutcome::VerifiedComplete,
                reason: None,
                completed_at: iso("2026-12-27T12:00:04Z"),
            })
            .await;
        assert!(matches!(
            direct_err,
            Err(EvidenceRepoError::UnverifiedCompletion(_))
        ));
        let e5 = repo
            .settle_completed_attempt(CompletionVerificationInput {
                invocation_id: r5.invocation.invocation_id,
                attempt: r5.evidence.attempt,
                observed_target: Some(ObservedTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                    driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
                    model: Some(StrictSingleLineId::new("openai-codex/gpt-6.2-sol").unwrap()),
                    effort: Some(WireEffortLevel::Xhigh),
                }),
                captured_packet_sha256: None,
                completed_at: iso("2026-12-27T12:00:05Z"),
            })
            .await
            .unwrap();
        assert_eq!(e5.outcome, Some(ExecutionOutcome::UnverifiedComplete));

        // 6. VerifiedComplete with exact matching observedTarget.
        let r6 = repo.reserve_invocation(make_reserve("o-6")).await.unwrap();
        repo.transition_to_starting(StartingTransitionInput {
            invocation_id: r6.invocation.invocation_id.clone(),
            attempt: r6.evidence.attempt,
            child_thread_id: ThreadId::new("c-6").unwrap(),
            binding: ExecutionBinding::Interactive,
            bound_target: make_bound(),
            packet_sha256: None,
            updated_at: iso("2026-12-27T12:00:02Z"),
        })
        .await
        .unwrap();
        repo.transition_to_running(
            r6.invocation.invocation_id.clone(),
            r6.evidence.attempt,
            iso("2026-12-27T12:00:03Z"),
        )
        .await
        .unwrap();
        let e6 = repo
            .settle_completed_attempt(CompletionVerificationInput {
                invocation_id: r6.invocation.invocation_id.clone(),
                attempt: r6.evidence.attempt,
                observed_target: Some(ObservedTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                    driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
                    model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
                    effort: Some(WireEffortLevel::Xhigh),
                }),
                captured_packet_sha256: None,
                completed_at: iso("2026-12-27T12:00:05Z"),
            })
            .await
            .unwrap();
        assert_eq!(e6.outcome, Some(ExecutionOutcome::VerifiedComplete));

        let inv_id = r6.invocation.invocation_id;
        let attempt = r6.evidence.attempt;
        // Passing `Terminal` in `allowed_from_states` must NEVER overwrite terminal evidence.
        let overwrite = repo
            .commit_terminal(TerminalCommitInput {
                invocation_id: inv_id.clone(),
                attempt,
                allowed_from_states: vec![
                    ExecutionEvidenceState::Running,
                    ExecutionEvidenceState::Terminal,
                ],
                observed_target: None,
                captured_packet_sha256: None,
                outcome: ExecutionOutcome::ExecutionFailed,
                reason: StrictNonEmptyString::new("attempted overwrite").ok(),
                completed_at: iso("2026-12-27T12:05:00Z"),
            })
            .await;
        assert!(matches!(overwrite, Err(EvidenceRepoError::Invalid(_))));
        assert_eq!(repo.get_evidence(&inv_id, attempt).await.unwrap().unwrap(), e6);

        // Reboot reconciliation settles uncertain pending/starting/running rows without relaunch.
        let r_starting = repo
            .reserve_invocation(make_reserve("uncertain-starting"))
            .await
            .unwrap();
        repo.transition_to_starting(StartingTransitionInput {
            invocation_id: r_starting.invocation.invocation_id.clone(),
            attempt: PositiveInt::new(1).unwrap(),
            child_thread_id: ThreadId::new("c-uncertain").unwrap(),
            binding: ExecutionBinding::Interactive,
            bound_target: make_bound(),
            packet_sha256: None,
            updated_at: iso("2026-12-27T12:00:06Z"),
        })
        .await
        .unwrap();

        let settled = repo
            .reconcile_uncertain_dispatches_on_reboot(iso("2026-12-27T12:05:00Z"))
            .await
            .unwrap();
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].state, ExecutionEvidenceState::Terminal);
        assert_eq!(settled[0].outcome, Some(ExecutionOutcome::StartupFailed));

        // Run-node server-side scope derivation uses exact JSON tuple encoding.
        let key = InvocationKey::derive_server_side(
            EnvironmentId::new("env-1").unwrap(),
            ProtocolProjectId::new("proj-1").unwrap(),
            &InvocationScope::RunNode {
                run_id: ExecutionRunId::new("run-1").unwrap(),
                plan_thread_id: PlanThreadId::new("T1").unwrap(),
            },
            StrictSingleLineId::new("req-node").unwrap(),
        )
        .unwrap();
        assert_eq!(key.scope_kind, InvocationScopeKind::RunNode);
        assert_eq!(key.scope_id.as_str(), "[\"run-1\",\"T1\"]");
    }

    #[tokio::test]
    async fn supplied_only_populates_ohmypi_binding_root_and_top_level_effort() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let repo = InvocationRepository::new(storage);
        let catalog = Arc::new(MockCatalog {
            snapshot: Mutex::new(sample_catalog(true)),
        });
        let policy = Arc::new(MockPolicy::new(true));
        let resolver = Arc::new(CapabilityResolver::new(
            catalog.clone(),
            policy.clone(),
            policy.clone(),
            Arc::new(MockMcpReadiness),
        ));
        let gate = Arc::new(StaticSuppliedOnlyGate {
            verdict: Mutex::new(SuppliedOnlyPolicyVerdict::allow_verbatim()),
        });
        let coordinator =
            SuppliedOnlyCoordinator::new(resolver.clone(), catalog, gate, repo.clone());
        let runtime = MockRuntime::new(false);

        let packet = "Diff:\n+let ok = true;";
        let req = SuppliedOnlyDelegationRequest {
            isolation: SuppliedOnlyIsolationLiteral::SuppliedOnly,
            write_scope: WriteScope::read_only(),
            target: SuppliedOnlyTarget {
                provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
                model: StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap(),
                effort: Some(WireEffortLevel::High),
                options: None,
                environment_id: Some(StrictSingleLineId::new("env-local").unwrap()),
            },
            task: StrictNonEmptyString::new(packet).unwrap(),
            client_request_id: StrictSingleLineId::new("req-so-top-effort").unwrap(),
            mode: None,
            timeout_ms: None,
            title: None,
            role: None,
            grant_ref: None,
            child_key: None,
            runtime_mode: None,
            interaction_mode: None,
        };
        let res = coordinator
            .dispatch(
                &req,
                SuppliedOnlyAdmissionContext {
                    local_environment_id: EnvironmentId::new("env-local").unwrap(),
                    project_id: ProtocolProjectId::new("proj-1").unwrap(),
                    scope: InvocationScope::Thread {
                        parent_thread_id: StrictSingleLineId::new("parent-so").unwrap(),
                    },
                    attachments_count: 0,
                    children_count: 0,
                    is_resume_or_followup: false,
                    existing_child_thread_id: None,
                    forwarded_or_remote: false,
                    caller_is_nested: false,
                    caller_profile: WorkerProfile::Interactive,
                    requested_worktree_path: None,
                    requested_project_switch: None,
                    extra_grant_paths: Vec::new(),
                    child_thread_id: ThreadId::new("child-so-top").unwrap(),
                    now: iso("2026-12-27T12:15:00Z"),
                },
                &runtime,
            )
            .await
            .unwrap();
        assert_eq!(res.evidence.state, ExecutionEvidenceState::Running);

        let turns = runtime.turns_started.lock().await.clone();
        assert_eq!(turns.len(), 1);
        let turn = &turns[0];
        assert_eq!(turn.workspace.workspace_root, PathBuf::from("/"));
        assert!(turn.workspace.worktree_path.is_none());
        assert_eq!(
            turn.options.get("thinking"),
            Some(&serde_json::Value::String("high".to_owned()))
        );
        let binding_val = turn
            .options
            .get("binding")
            .expect("options.binding must be populated for OhMyPiRuntime");
        let parsed_binding: ExecutionBinding = serde_json::from_value(binding_val.clone()).unwrap();
        assert!(matches!(
            parsed_binding,
            ExecutionBinding::SuppliedOnly {
                profile: SuppliedOnlyProfileV1::V1,
                ..
            }
        ));

        // Verify resolver.dispatch_with_live_reresolution also preserves top-level effort + binding.
        let dispatch_rt = MockRuntime::new(false);
        let input = DispatchDelegationInput {
            environment_id: EnvironmentId::new("env-local").unwrap(),
            project_id: ProtocolProjectId::new("proj-1").unwrap(),
            scope: InvocationScope::Thread {
                parent_thread_id: StrictSingleLineId::new("parent-disp").unwrap(),
            },
            request_id: StrictSingleLineId::new("req-disp-top-effort").unwrap(),
            child_thread_id: ThreadId::new("child-disp-top").unwrap(),
            worker_profile: WorkerProfile::Interactive,
            linked_worktree_reviewer_requires_supplied_only: false,
            preflight: BodylessPreflightRequest {
                mode: PreflightModeLiteral::Preflight,
                isolation: DelegationIsolation::Worktree,
                write_scope: WriteScope::read_only(),
                target: PreflightTarget {
                    provider_instance_id: Some(
                        ProviderInstanceId::new("ohmypi").unwrap(),
                    ),
                    driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
                    model: Some(
                        StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap(),
                    ),
                    effort: Some(WireEffortLevel::High),
                    options: None,
                    environment_id: None,
                    project_id: None,
                },
                worktree_path: None,
            },
            binding: ExecutionBinding::CheckoutReadOnly {
                checkout: CanonicalAbsPath::new("/tmp").unwrap(),
                identity: StrictSingleLineId::new("fixture").unwrap(),
            },
            bound_target: BoundTargetV1 {
                version: TARGET_VERSION_V1,
                provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                driver_kind: Some(ProviderDriverKind::new("ohmypi").unwrap()),
                model: StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap(),
                effort: Some(WireEffortLevel::High),
                options: None,
            },
            workspace: WorkspaceHandle::new(
                ProjectId::from(ProtocolProjectId::new("proj-1").unwrap()),
                PathBuf::from("/tmp"),
            ),
            prompt: "Run task".to_owned(),
            now: iso("2026-12-27T12:16:00Z"),
        };
        let mut wrong_scope = input.clone();
        wrong_scope.binding = ExecutionBinding::Interactive;
        let mut wrong_model = input.clone();
        wrong_model.bound_target.model = StrictSingleLineId::new("other-model").unwrap();
        let mut supplied = input.clone();
        supplied.preflight.isolation = DelegationIsolation::SuppliedOnly;
        for invalid in [wrong_scope, wrong_model, supplied] {
            assert!(matches!(
                resolver.dispatch_with_live_reresolution(&repo, &dispatch_rt, invalid).await,
                Err(CapabilityError::InvalidRequest(_))
            ));
        }
        assert!(dispatch_rt.turns_started.lock().await.is_empty());
        let dispatched = resolver
            .dispatch_with_live_reresolution(&repo, &dispatch_rt, input)
            .await
            .unwrap();
        assert_eq!(dispatched.evidence.state, ExecutionEvidenceState::Running);
        let disp_turns = dispatch_rt.turns_started.lock().await.clone();
        assert_eq!(disp_turns.len(), 1);
        assert_eq!(
            disp_turns[0].options.get("thinking"),
            Some(&serde_json::Value::String("high".to_owned()))
        );
        assert!(disp_turns[0].options.contains_key("binding"));
    }

    #[tokio::test]
    async fn project_tools_list_live_evaluates_mapped_policy_operation() {
        use crate::mcp::{McpFamilyReadinessEvaluator, McpReadinessSnapshot, McpToolkitRegistry};

        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let readiness = Arc::new(McpFamilyReadinessEvaluator::new(
            Arc::new(McpToolkitRegistry::new_full()),
            McpReadinessSnapshot::all_ready(),
        ));
        let concrete_policy = Arc::new(
            crate::policy::PolicySink::from_storage(storage).with_family_readiness(readiness.clone()),
        );
        let catalog = Arc::new(MockCatalog {
            snapshot: Mutex::new(sample_catalog(true)),
        });
        let commissioning = Arc::new(MockPolicy::new(true));
        let resolver = CapabilityResolver::new(catalog, concrete_policy, commissioning, readiness)
            .with_execution_runs_v1_override(true);

        let proj = ProjectId::from(ProtocolProjectId::new("proj-1").unwrap());
        let live_tools = resolver
            .project_tools_list(
                "live-session",
                &proj,
                WorkerProfile::Interactive,
                CapabilityDecisionScope::Live,
            )
            .await
            .unwrap();
        for op in ["executionPlans.check", "executionPlans.prepare", "executionRuns.start"] {
            let tool = live_tools
                .tools
                .iter()
                .find(|t| t.tool_name == op)
                .unwrap_or_else(|| panic!("missing live tool {op}"));
            assert_eq!(tool.decision.operation.as_str(), op);
            assert_eq!(tool.decision.readiness, CapabilityReadiness::Ready);
            assert!(tool.decision.is_ready(), "{op} should be ready under concrete PolicySink");
        }
    }
}
