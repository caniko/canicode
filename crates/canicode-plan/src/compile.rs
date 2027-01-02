use std::collections::{HashMap, HashSet};

use canicode_protocol::execution_plans::{
    DeclaredPhase, ExternalGateSpec, PhaseBarrierPolicy, RepoScopedPath, RepositoryBinding,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::dag::{DeclaredDag, WaveLayer, solve_declared_dag};
use crate::grammar::{
    BudgetConfig, CompiledExecutionPlan as LegacyPlan, CompiledThread as TaskThread, DependencyEdge,
    DiagnosticSeverity, EnvironmentId, ModelRoleAssignment, PLAN_LIMITS, ParseDiagnostic,
    ParseDiagnosticCode, PlanDocument, PlanGraph, PlanThreadId, ProjectId, ReviewPolicy, Routes,
    is_trimmed_non_empty, is_valid_model_role_id, is_valid_plan_thread_id,
    is_valid_provider_instance_id, utf16_len,
};
use crate::ownership::{
    ThreadOwnership, glob_syntax_regex, validate_multi_repo_ownership, validate_workspace_ownership,
};
use crate::roles::ResolvedRoutes;
use crate::scan::{PlanHeaders, ScannedPlan};

pub const HANDOFF_MAX_WORDS: u32 = 250;
pub const TASK_LIMIT_MESSAGE: &str = "Rendered task exceeds 120,000 UTF-16 units.";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileTarget {
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub roles_revision: i64,
    pub policy_snapshot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledThread {
    #[serde(flatten)]
    pub thread: TaskThread,
    pub declared_phase_id: String,
    pub declared_phase_ordinal: usize,
    pub dag_layer: usize,
    pub required_external_gates: Vec<String>,
}

impl std::ops::Deref for CompiledThread {
    type Target = TaskThread;

    fn deref(&self) -> &Self::Target {
        &self.thread
    }
}

/// A declared plan has no scheduling `waves`: only the phase sequence imposes barriers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledExecutionPlan {
    pub version: u32,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub title: String,
    pub budget: BudgetConfig,
    pub review_policy: ReviewPolicy,
    pub handoff_max_words: u32,
    pub threads: Vec<CompiledThread>,
    pub edges: Vec<DependencyEdge>,
    pub declared_phases: Vec<DeclaredPhase>,
    pub phase_barrier_policy: PhaseBarrierPolicy,
    pub dag_layers: Vec<WaveLayer>,
    pub external_gates: Vec<ExternalGateSpec>,
    pub repositories: Vec<RepositoryBinding>,
    pub critical_path: Vec<PlanThreadId>,
    pub max_parallelism: usize,
    pub initial_frontier: Vec<PlanThreadId>,
    pub roles_revision: u64,
    pub policy_snapshot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum CompileError {
    #[error("{TASK_LIMIT_MESSAGE}")]
    TaskTooLarge,
}

fn file_list(files: &[String]) -> String {
    if files.is_empty() {
        "None".to_string()
    } else {
        format!("- {}", files.join("\n- "))
    }
}

fn try_render_task(thread: &TaskThread, budget: &BudgetConfig) -> Option<String> {
    let review_policy = ReviewPolicy::canonical();
    let selection = &thread.review.selection;
    let effort = &thread.review.effort;
    let task = format!(
        "{}: {}\n\
\n\
{}\n\
\n\
Task boundaries (authoritative):\n\
Owned files (edit only these; reads are unrestricted):\n\
{}\n\
Reference files (starting points; read other relevant files freely without asking):\n\
{}\n\
\n\
Context budget (tokens): estimated peak {}, target {}.\n\
Prepare a handoff at {}. Stop at {}. Ceiling: {}. Window: {}.\n\
Keep the handoff manifest to {} words or fewer.\n\
\n\
Review: {} / {} {}, fresh context with no inherited conversation history.\n\
Send only the acceptance criteria and contracts, owned-file diff, and targeted test output.\n\
Maximum review passes: {}. Maximum fix cycles: {}. Re-run targeted tests after fixes.",
        thread.display_label,
        thread.title,
        thread.prompt,
        file_list(&thread.owned_files),
        file_list(&thread.read_only_refs),
        thread.est_peak_context,
        budget.target,
        budget.handoff,
        budget.stop,
        budget.ceiling,
        budget.window,
        HANDOFF_MAX_WORDS,
        selection.instance_id,
        selection.model,
        effort,
        review_policy.max_passes,
        review_policy.max_fix_cycles,
    );
    (utf16_len(&task) <= PLAN_LIMITS.max_task_chars).then_some(task)
}

pub fn render_task(thread: &TaskThread, budget: &BudgetConfig) -> Result<String, CompileError> {
    try_render_task(thread, budget).ok_or(CompileError::TaskTooLarge)
}

fn failure(
    code: ParseDiagnosticCode,
    line: usize,
    thread_id: Option<String>,
    field: Option<String>,
    message: String,
    fix: String,
) -> Vec<ParseDiagnostic> {
    vec![ParseDiagnostic {
        code,
        severity: DiagnosticSeverity::Error,
        line,
        column: 1,
        thread_id,
        related_ids: None,
        field,
        message,
        fix,
    }]
}

fn assignment_valid(a: &ModelRoleAssignment) -> bool {
    is_valid_model_role_id(&a.role)
        && is_valid_provider_instance_id(&a.selection.instance_id)
        && is_trimmed_non_empty(&a.selection.model)
        && is_trimmed_non_empty(&a.effort)
        && a.fresh_context
}

fn validate_legacy_graph(graph: &PlanGraph) -> Result<(), Vec<ParseDiagnostic>> {
    let document = &graph.document;
    let analysis = &graph.analysis;
    let mut waves = HashMap::with_capacity(document.threads.len());
    for thread in &document.threads {
        if waves.insert(thread.id.as_str(), thread.declared_wave).is_some() {
            return Err(schema_error());
        }
    }

    let dependencies = document.threads.iter().flat_map(|thread| {
        thread.depends_on.iter().map(|from| (from, &thread.id))
    });
    for (from, to) in dependencies.chain(analysis.edges.iter().map(|e| (&e.from, &e.to))) {
        let (Some(parent), Some(child)) = (waves.get(from.as_str()), waves.get(to.as_str())) else {
            return Err(schema_error());
        };
        if let (Some(q), Some(p)) = (parent, child)
            && q > p
        {
            let source = document
                .threads
                .iter()
                .position(|thread| &thread.id == to)
                .and_then(|i| document.source_map.threads.get(i));
            let field = crate::grammar::dependency_field(source.map(|s| &s.fields));
            return Err(failure(
                ParseDiagnosticCode::Dependency,
                source.map_or(1, |s| s.fields.get(field).unwrap_or(&s.metadata).line),
                Some(to.clone()),
                Some(field.into()),
                format!("Phase-order inversion: {to} in wave {p} depends on {from} in wave {q}."),
                "Move the dependency to this or an earlier wave, or remove the edge.".into(),
            ));
        }
    }

    // Explicit wave metadata does not make a declared phase representable by ASAP layers.
    for (thread, source) in document.threads.iter().zip(&document.source_map.threads) {
        let inherited = thread.declared_wave.is_some()
            && !source.fields.contains_key("wave")
            && !source.fields.contains_key("waveDependsOn");
        if inherited
            || source.fields.contains_key("phase")
            || source.fields.contains_key("externalGates")
        {
            return Err(failure(
                ParseDiagnosticCode::Stage,
                source.header.line,
                Some(thread.id.clone()),
                None,
                "The v1 plan cannot retain declared phases or external gates.".into(),
                "Use scan_plan_with_headers and compile_declared_execution_plan.".into(),
            ));
        }
    }
    if !analysis
        .waves
        .iter()
        .flatten()
        .chain(&analysis.critical_path)
        .chain(&analysis.initial_frontier)
        .all(|id| waves.contains_key(id.as_str()))
    {
        return Err(schema_error());
    }
    Ok(())
}

fn schema_error() -> Vec<ParseDiagnostic> {
    failure(
        ParseDiagnosticCode::Format,
        1,
        None,
        None,
        "The compiled plan does not match the execution plan schema.".to_string(),
        "Check the plan title, target, model assignments and thread references.".to_string(),
    )
}

fn compile_threads<T>(
    document: &PlanDocument,
    routes: &Routes,
    target: &CompileTarget,
    mut schedule: impl FnMut(TaskThread) -> T,
) -> Result<(u64, Vec<T>), Vec<ParseDiagnostic>> {
    let roles_revision = u64::try_from(target.roles_revision).map_err(|_| schema_error())?;
    if !is_trimmed_non_empty(&target.environment_id)
        || !is_trimmed_non_empty(&target.project_id)
        || !is_trimmed_non_empty(&document.title)
        || !document.budget.is_valid()
    {
        return Err(schema_error());
    }
    let mut threads = Vec::with_capacity(document.threads.len());
    let mut ids = HashSet::with_capacity(document.threads.len());
    for (index, thread) in document.threads.iter().enumerate() {
        if !is_valid_plan_thread_id(&thread.id) || !ids.insert(thread.id.to_ascii_lowercase()) {
            return Err(schema_error());
        }
        if thread.est_peak_context >= document.budget.stop {
            let line = document.source_map.threads.get(index).map_or(1, |source| {
                source.fields.get("estPeakContext").unwrap_or(&source.metadata).line
            });
            return Err(failure(
                ParseDiagnosticCode::Budget,
                line,
                Some(thread.id.clone()),
                Some("estPeakContext".into()),
                format!(
                    "{}: estimated peak {} must be below the stop of {} tokens.",
                    thread.id, thread.est_peak_context, document.budget.stop
                ),
                "Split the thread.".into(),
            ));
        }
        let Some(route) = routes.get(&thread.id) else {
            let line = document
                .source_map
                .threads
                .get(index)
                .map_or(1, |m| m.header.line);
            return Err(failure(
                ParseDiagnosticCode::Role,
                line,
                Some(thread.id.clone()),
                None,
                format!("{} needs both a run model and a review model.", thread.id),
                "Resolve both model assignments before compiling.".to_string(),
            ));
        };
        if !is_trimmed_non_empty(&thread.id)
            || !assignment_valid(&route.run)
            || !assignment_valid(&route.review)
        {
            return Err(schema_error());
        }
        let task = TaskThread {
            id: thread.id.clone(),
            display_label: thread.display_label.clone(),
            title: thread.title.clone(),
            kind: thread.kind,
            section: thread.section,
            depends_on: thread.depends_on.clone(),
            owned_files: thread.owned_files.clone(),
            read_only_refs: thread.read_only_refs.clone(),
            est_peak_context: thread.est_peak_context,
            run_why: thread.run_why.clone(),
            review_why: thread.review_why.clone(),
            prompt: thread.prompt.clone(),
            run: route.run.clone(),
            review: route.review.clone(),
        };
        if try_render_task(&task, &document.budget).is_none() {
            let line = document
                .source_map
                .threads
                .get(index)
                .map_or(1, |m| m.prompt.line);
            return Err(failure(
                ParseDiagnosticCode::Limit,
                line,
                Some(thread.id.clone()),
                Some("prompt".to_string()),
                TASK_LIMIT_MESSAGE.to_string(),
                "Shorten the prompt or split the thread.".to_string(),
            ));
        }
        threads.push(schedule(task));
    }
    Ok((roles_revision, threads))
}

pub fn compile_execution_plan(
    graph: &PlanGraph,
    target: &CompileTarget,
) -> Result<LegacyPlan, Vec<ParseDiagnostic>> {
    compile_graph(graph, target, false)
}

impl crate::SourcePlan {
    pub fn compile_for_storage(
        &self,
        target: &CompileTarget,
    ) -> Result<LegacyPlan, Vec<ParseDiagnostic>> {
        compile_graph(&self.graph, target, self.declared)
    }
}

fn compile_graph(
    graph: &PlanGraph,
    target: &CompileTarget,
    declared: bool,
) -> Result<LegacyPlan, Vec<ParseDiagnostic>> {
    if graph
        .diagnostics
        .iter()
        .any(|issue| issue.severity == DiagnosticSeverity::Error)
    {
        return Err(graph.diagnostics.clone());
    }
    if !declared {
        validate_legacy_graph(graph)?;
    }

    let document = &graph.document;
    let analysis = &graph.analysis;
    let (roles_revision, threads) = compile_threads(document, &graph.routes, target, |task| task)?;
    let compiled = LegacyPlan {
        version: 1,
        environment_id: target.environment_id.clone(),
        project_id: target.project_id.clone(),
        title: document.title.clone(),
        budget: document.budget,
        review_policy: ReviewPolicy::canonical(),
        handoff_max_words: HANDOFF_MAX_WORDS,
        threads,
        edges: analysis.edges.clone(),
        waves: analysis.waves.clone(),
        critical_path: analysis.critical_path.clone(),
        max_parallelism: analysis.max_parallelism,
        initial_frontier: analysis.initial_frontier.clone(),
        roles_revision,
        policy_snapshot: target.policy_snapshot.clone(),
    };

    Ok(compiled)
}

fn validate_declared_ownership(
    document: &PlanDocument,
    headers: &PlanHeaders,
    dag: &DeclaredDag<'_>,
) -> Result<(), Vec<ParseDiagnostic>> {
    if headers.repositories.is_empty()
        && document.threads.iter().all(|t| {
            t.owned_files
                .iter()
                .chain(&t.read_only_refs)
                .all(|p| !p.contains(':'))
        })
    {
        let issues = validate_workspace_ownership(document, &dag.analysis, |a, b| {
            dag.membership[a].ordinal == dag.membership[b].ordinal
        });
        return if issues.is_empty() { Ok(()) } else { Err(issues) };
    }

    let mut references = Vec::with_capacity(document.threads.len());
    for (thread, source) in document.threads.iter().zip(&document.source_map.threads) {
        let invalid = |field: &str| {
            failure(
                ParseDiagnosticCode::Ownership,
                source.fields.get(field).unwrap_or(&source.metadata).line,
                Some(thread.id.clone()),
                Some(field.into()),
                format!("{} requires repository-qualified paths.", thread.id),
                "Use repo:path for every file and scan the updated plan again.".into(),
            )
        };
        // The headers are a projection: never authorize a missing or stale write entry.
        let owned = headers.qualified_owned_files.get(&thread.id).into_iter().flatten();
        if !thread
            .owned_files
            .iter()
            .map(|p| PlanHeaders::split_path(p))
            .eq(owned.map(|p| Some((p.repo_id.as_str(), p.path.as_str()))))
        {
            return Err(invalid("ownedFiles"));
        }
        if let Some(paths) = headers.qualified_owned_files.get(&thread.id)
            && paths.iter().any(|p| glob_syntax_regex().is_match(&p.path))
        {
            return Err(failure(
                ParseDiagnosticCode::Glob,
                source.fields.get("ownedFiles").unwrap_or(&source.metadata).line,
                Some(thread.id.clone()),
                Some("ownedFiles".into()),
                format!("{} owns a Preview-only pattern.", thread.id),
                "List concrete repository-qualified files before Prepare.".into(),
            ));
        }
        let mut refs = Vec::with_capacity(thread.read_only_refs.len());
        for raw in &thread.read_only_refs {
            let (repo, path) =
                PlanHeaders::split_path(raw).ok_or_else(|| invalid("readOnlyRefs"))?;
            refs.push(RepoScopedPath {
                repo_id: repo.into(),
                path: path.into(),
            });
        }
        references.push(refs);
    }
    let scopes: Vec<_> = document
        .threads
        .iter()
        .zip(&references)
        .map(|(thread, refs)| ThreadOwnership {
            id: &thread.id,
            phase_id: &dag.membership[thread.id.as_str()].phase_id,
            owned_files: headers
                .qualified_owned_files
                .get(&thread.id)
                .map_or(&[], Vec::as_slice),
            read_only_refs: refs,
        })
        .collect();
    let mut diagnostics =
        validate_multi_repo_ownership(&headers.repositories, &scopes, &dag.analysis.ancestors);
    if diagnostics.is_empty() {
        return Ok(());
    }
    for issue in &mut diagnostics {
        if let Some(index) = scopes
            .iter()
            .position(|t| Some(t.id) == issue.thread_id.as_deref())
        {
            let source = &document.source_map.threads[index];
            issue.line = issue
                .field
                .as_ref()
                .and_then(|f| source.fields.get(f))
                .unwrap_or(&source.metadata)
                .line;
        }
    }
    Err(diagnostics)
}

struct CheckedDag<'a> {
    dag: DeclaredDag<'a>,
    required: HashMap<&'a str, Vec<String>>,
}

fn check_declared_dag<'a>(
    document: &PlanDocument,
    headers: &'a PlanHeaders,
) -> Result<CheckedDag<'a>, Vec<ParseDiagnostic>> {
    let mut dag = solve_declared_dag(document, headers)?;
    validate_declared_ownership(document, headers, &dag)?;
    let mut required: HashMap<&str, Vec<String>> = HashMap::new();
    let mut gate_ids = HashSet::new();
    for gate in &headers.external_gates {
        let gate_line = headers
            .gate_spans
            .get(&gate.gate_id)
            .and_then(|spans| spans.first())
            .map_or(document.source_map.section_a.line, |span| span.line);
        if !gate_ids.insert(&gate.gate_id) {
            return Err(failure(
                ParseDiagnosticCode::DuplicateId,
                gate_line,
                None,
                Some("externalGates".into()),
                format!("Duplicate external gate {}.", gate.gate_id),
                "Declare each external gate only once.".into(),
            ));
        }
        for id in &gate.required_by_threads {
            if !dag.membership.contains_key(id.as_str()) {
                return Err(failure(
                    ParseDiagnosticCode::Dependency,
                    gate_line,
                    Some(id.clone()),
                    Some("externalGates".into()),
                    format!(
                        "External gate {} references unknown thread {id}.",
                        gate.gate_id
                    ),
                    "Require this gate only on declared threads.".into(),
                ));
            }
            required.entry(id).or_default().push(gate.gate_id.clone());
        }
    }
    dag.analysis
        .initial_frontier
        .retain(|id| !required.contains_key(id.as_str()));
    Ok(CheckedDag { dag, required })
}

/// Structural validation for clients without a live routing catalog.
pub fn analyze_declared_plan(
    document: &PlanDocument,
    headers: &PlanHeaders,
) -> Result<crate::GraphAnalysis, Vec<ParseDiagnostic>> {
    Ok(check_declared_dag(document, headers)?.dag.analysis)
}

/// Compile the paired outputs of `scan_plan_with_headers` without projecting them onto v1 waves.
pub fn compile_declared_execution_plan(
    scanned: &ScannedPlan,
    headers: PlanHeaders,
    resolved: &ResolvedRoutes,
    target: &CompileTarget,
) -> Result<CompiledExecutionPlan, Vec<ParseDiagnostic>> {
    for issues in [&scanned.diagnostics, &resolved.diagnostics] {
        if issues.iter().any(|d| d.severity == DiagnosticSeverity::Error) {
            return Err(issues.clone());
        }
    }
    let document = &scanned.document;
    let CheckedDag { dag, mut required } = check_declared_dag(document, &headers)?;
    let DeclaredDag { analysis, membership } = dag;
    let mut layer_by_id = HashMap::with_capacity(document.threads.len());
    for (index, layer) in analysis.waves.iter().enumerate() {
        for id in layer {
            layer_by_id.insert(id.as_str(), index);
        }
    }
    let (roles_revision, threads) = compile_threads(document, &resolved.routes, target, |thread| {
        let id = thread.id.as_str();
        let phase = membership[id];
        CompiledThread {
            declared_phase_id: phase.phase_id.clone(),
            declared_phase_ordinal: phase.ordinal,
            dag_layer: layer_by_id[id],
            required_external_gates: required.remove(id).unwrap_or_default(),
            thread,
        }
    })?;
    Ok(CompiledExecutionPlan {
        version: 1,
        environment_id: target.environment_id.clone(),
        project_id: target.project_id.clone(),
        title: document.title.clone(),
        budget: document.budget,
        review_policy: ReviewPolicy::canonical(),
        handoff_max_words: HANDOFF_MAX_WORDS,
        threads,
        edges: analysis.edges,
        declared_phases: headers.declared_phases,
        phase_barrier_policy: PhaseBarrierPolicy::StrictPhaseBarrier,
        dag_layers: analysis.waves,
        external_gates: headers.external_gates,
        repositories: headers.repositories,
        critical_path: analysis.critical_path,
        max_parallelism: analysis.max_parallelism,
        initial_frontier: analysis.initial_frontier,
        roles_revision,
        policy_snapshot: target.policy_snapshot.clone(),
    })
}
