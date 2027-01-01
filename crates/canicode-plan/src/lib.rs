#![forbid(unsafe_code)]

//! Pure, `wasm32`-compatible Canicode Markdown execution-plan engine with TS parity.
//! Contains zero host I/O, filesystem, or async runtime dependencies.

use std::collections::{BTreeMap, HashSet};

use sha2::{Digest, Sha256};

pub mod compile;
pub mod dag;
pub mod grammar;
pub mod ownership;
pub mod patch;
pub mod prompt;
pub mod roles;
pub mod scan;
pub mod scheduler_state;

pub use compile::{
    CompileError, CompileTarget, CompiledExecutionPlan as DeclaredExecutionPlan,
    CompiledThread as DeclaredThread, HANDOFF_MAX_WORDS, TASK_LIMIT_MESSAGE,
    compile_declared_execution_plan, compile_execution_plan, render_task,
};
pub use dag::{FrontierStatus, SolvedDag, WaveLayer, compare_ids, runnable_frontier, solve_dag};
pub use grammar::{
    BUILTIN_MODEL_ROLES, Block, BudgetConfig, CatalogModel, CompiledExecutionPlan, CompiledThread,
    DEFAULT_BUDGET, DependencyEdge, DiagnosticSeverity, EndOfCycleReview, EnvironmentId, Fence,
    GraphAnalysis, Line, ModelHint, ModelRoleAssignment, ModelRoleId, ModelRolePin, ModelSelection,
    ModelSpec, PLAN_LIMITS, ParseDiagnostic, ParseDiagnosticCode, Pin, PlanDocument, PlanGraph,
    PlanLimits, PlanSection, PlanSourceMap, PlanThreadId, ProjectId, ProviderInstanceId,
    ProviderOptionChoice, ProviderOptionDescriptor, ProviderOptionRole, ProviderOptionSelection,
    ProviderOptionSelectionValue, ReviewPolicy, RoleAssignmentSource, Routes, RoutingContext,
    SourceSpan, SummaryRow, ThreadKind, ThreadNode, ThreadRoute, ThreadSourceMap, UnavailableRole,
    blocks, context_tokens, dependency_field, has_plan_document_marker, is_trimmed_non_empty,
    is_valid_model_role_id, is_valid_pin, is_valid_plan_thread_id, is_valid_provider_instance_id,
    list, model_spec, thread_id, unquote, utf16_len, utf16_slice, utf16_to_byte_offset,
    wave_and_dependencies,
};
pub use ownership::{
    Intersection, MAX_GLOB_STATES, PlanDiagnostic, RepoPath, StateBudget, ThreadOwnership, fold_case,
    globs_overlap, normalize_nfc, normalize_repo_path, validate_multi_repo_ownership,
    validate_ownership, validate_repo_bindings,
};
pub use patch::{
    ModelChoice, PatchError, PlanSourcePatch, ThreadChanges, ThreadModelPins, apply_plan_edit,
};
pub use prompt::{
    CatalogEntry, PLAN_DASH, PlanningPromptConfig, WAVE_MAP_HEADER, generate_planning_prompt,
};
pub use roles::{
    BUILT_IN_ROLES, BuiltInRoleDefinition, ResolvedRoutes, RoleSide, infer_role_from_parts,
    infer_role_from_thread, resolve_routes,
};
pub use scan::{
    PLAN_SOURCE_SIZE_LIMIT_FIX, PLAN_SOURCE_SIZE_LIMIT_MESSAGE, PlanHeaders, ScannedPlan, scan_plan,
    scan_plan_with_headers,
};
pub use scheduler_state::phase_barrier;
pub use scheduler_state::{
    ExecutionNodeStatus, ExecutionRunNodeState, ExecutionRunStatus, HandoffManifest,
    MAX_WATCHDOG_CONTINUATIONS, RunNodes, SchedulerPlan, SchedulerRun, WatchdogAction,
    WatchdogDecision, apply_node_failure_cascade, build_continuation_task_prompt,
    derive_run_status, evaluate_context_pressure, init_execution_run_nodes,
    parse_and_validate_handoff_manifest, reset_node_for_retry, select_next_dispatchable_nodes,
};

/// Validates that `source` does not exceed the 524,288 UTF-8 byte (512 KiB) limit.
#[expect(
    clippy::result_large_err,
    reason = "Callers move the diagnostic directly into the plan's diagnostic vector"
)]
pub fn validate_plan_source_bytes(source: &str) -> Result<(), ParseDiagnostic> {
    if source.len() > PLAN_LIMITS.max_bytes {
        return Err(ParseDiagnostic {
            code: ParseDiagnosticCode::Limit,
            severity: DiagnosticSeverity::Error,
            line: 1,
            column: 1,
            thread_id: None,
            related_ids: None,
            field: Some("source".to_string()),
            message: PLAN_SOURCE_SIZE_LIMIT_MESSAGE.to_string(),
            fix: PLAN_SOURCE_SIZE_LIMIT_FIX.to_string(),
        });
    }
    Ok(())
}

/// Computes the lowercase hex SHA-256 digest of `source`, rejecting inputs > 512 KiB BEFORE hashing.
#[expect(
    clippy::result_large_err,
    reason = "The public hashing API returns the same by-value diagnostic as source validation"
)]
pub fn sha256_plan_source(source: &str) -> Result<String, ParseDiagnostic> {
    validate_plan_source_bytes(source)?;
    let digest = Sha256::digest(source.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn budget_limit(peak: u64, budget: BudgetConfig) -> Option<(&'static str, u64)> {
    if peak > budget.window {
        Some(("window", budget.window))
    } else if peak >= budget.ceiling {
        Some(("ceiling", budget.ceiling))
    } else if peak >= budget.stop {
        Some(("stop", budget.stop))
    } else if peak >= budget.handoff {
        Some(("handoff", budget.handoff))
    } else if peak > budget.target {
        Some(("target", budget.target))
    } else {
        None
    }
}

pub fn parse_plan_document(source: &str, context: &RoutingContext) -> PlanGraph {
    if let Err(limit_issue) = validate_plan_source_bytes(source) {
        return PlanGraph {
            document: PlanDocument::default(),
            analysis: GraphAnalysis::default(),
            diagnostics: vec![limit_issue],
            routes: BTreeMap::new(),
        };
    }
    parse_scanned_plan(scan_plan(source), None, context)
}

/// A checked source graph for storage alongside its original Markdown. DAG layers alone
/// cannot reconstruct declared phase barriers, repository bindings or human gates.
pub struct SourcePlan {
    graph: PlanGraph,
    declared: bool,
}

impl SourcePlan {
    pub fn parse(source: &str, context: &RoutingContext) -> Self {
        let (scan, headers) = scan_plan_with_headers(source);
        let declared = !headers.declared_phases.is_empty();
        Self {
            graph: parse_scanned_plan(scan, declared.then_some(&headers), context),
            declared,
        }
    }

    pub fn graph(&self) -> &PlanGraph {
        &self.graph
    }
}

fn parse_scanned_plan(
    scan: ScannedPlan,
    declarations: Option<&PlanHeaders>,
    context: &RoutingContext,
) -> PlanGraph {
    let mut diagnostics: Vec<ParseDiagnostic> = Vec::new();
    let mut report = |issue: ParseDiagnostic| {
        if diagnostics.len() < PLAN_LIMITS.max_diagnostics {
            diagnostics.push(issue);
        } else if diagnostics
            .last()
            .and_then(|d| d.field.as_deref())
            != Some("diagnostics")
            && let Some(last) = diagnostics.last_mut()
        {
            *last = ParseDiagnostic {
                code: ParseDiagnosticCode::Limit,
                severity: DiagnosticSeverity::Error,
                field: Some("diagnostics".to_string()),
                line: issue.line,
                column: issue.column,
                thread_id: None,
                related_ids: None,
                message: format!("More than {} diagnostics.", PLAN_LIMITS.max_diagnostics),
                fix: "Resolve earlier diagnostics and parse again.".to_string(),
            };
        }
    };

    let ScannedPlan {
        document,
        diagnostics: scanned,
    } = scan;

    for issue in &scanned {
        if issue.code != ParseDiagnosticCode::Summary
            && issue.field.as_deref() != Some("diagnostics")
        {
            report(issue.clone());
        }
    }

    let analysis = if let Some(headers) = declarations {
        compile::analyze_declared_plan(&document, headers).unwrap_or_else(|issues| {
            for issue in issues {
                report(issue);
            }
            GraphAnalysis::default()
        })
    } else {
        let dag = solve_dag(&document);
        for issue in dag.diagnostics {
            if issue.code != ParseDiagnosticCode::DuplicateId {
                report(issue);
            }
        }
        for issue in validate_ownership(&document, &dag.analysis) {
            report(issue);
        }
        dag.analysis
    };

    let budget = document.budget;
    for (index, thread) in document.threads.iter().enumerate() {
        let peak = thread.est_peak_context;
        let Some((limit, threshold)) = budget_limit(peak, budget) else {
            continue;
        };
        let location = &document.source_map.threads[index];
        let line = location
            .fields
            .get("estPeakContext")
            .copied()
            .unwrap_or(location.metadata)
            .line;
        let verb = if peak > threshold {
            "exceeds"
        } else {
            "reaches"
        };
        let hard_stop = peak >= budget.stop;
        report(ParseDiagnostic {
            code: ParseDiagnosticCode::Budget,
            severity: if hard_stop {
                DiagnosticSeverity::Error
            } else {
                DiagnosticSeverity::Warning
            },
            thread_id: Some(thread.id.clone()),
            related_ids: None,
            field: Some("estPeakContext".to_string()),
            line,
            column: 1,
            message: format!(
                "{}: {peak} tokens {verb} the {limit} of {threshold}.",
                thread.id
            ),
            fix: if hard_stop {
                "Split the thread.".to_string()
            } else {
                "Reduce scope or plan a handoff.".to_string()
            },
        });
    }

    for issue in &scanned {
        if issue.code == ParseDiagnosticCode::Summary {
            report(issue.clone());
        }
    }

    let section_a = document.source_map.section_a;
    if section_a.end > section_a.start {
        let mut listed: HashSet<&str> = HashSet::new();
        for row in &document.summary {
            if !listed.insert(row.id.as_str()) {
                report(ParseDiagnostic {
                    code: ParseDiagnosticCode::Summary,
                    severity: DiagnosticSeverity::Warning,
                    field: Some("sectionA".to_string()),
                    thread_id: Some(row.id.clone()),
                    related_ids: None,
                    line: row.span.line,
                    column: 1,
                    message: format!("Repeated Wave Map row for {}.", row.id),
                    fix: "Refresh Section A from the thread metadata.".to_string(),
                });
            }
        }
        for thread in &document.threads {
            if !listed.contains(thread.id.as_str()) {
                report(ParseDiagnostic {
                    code: ParseDiagnosticCode::Summary,
                    severity: DiagnosticSeverity::Warning,
                    field: Some("sectionA".to_string()),
                    thread_id: Some(thread.id.clone()),
                    related_ids: None,
                    line: section_a.line,
                    column: 1,
                    message: format!("Missing Wave Map row for {}.", thread.id),
                    fix: "Refresh Section A from the thread metadata.".to_string(),
                });
            }
        }
    }

    let ResolvedRoutes {
        routes,
        diagnostics: routing,
    } = resolve_routes(&document, context);
    for issue in routing {
        report(issue);
    }

    if let Some(overflow) = scanned.last()
        && overflow.field.as_deref() == Some("diagnostics")
    {
        report(overflow.clone());
    }

    PlanGraph {
        document,
        analysis,
        diagnostics,
        routes,
    }
}
