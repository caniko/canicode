#![forbid(unsafe_code)]

//! Lossless conversions between pure `canicode_plan` types and wire `canicode_protocol` types.

use canicode_plan::grammar as plan;
use canicode_protocol::execution_plans as proto;
use canicode_protocol::primitives::{
    BooleanProviderOptionRole, EnvironmentId, ModelRoleId, ModelSelection, PlanThreadId,
    PositiveInt, ProjectId, ProviderInstanceId, ProviderOptionChoice, ProviderOptionDescriptor,
    ProviderOptionSelection, ProviderOptionSelectionValue, ProviderOptionSelections,
    SelectProviderOptionRole, TrimmedNonEmptyString,
};

pub fn proto_budget_to_plan(b: proto::BudgetConfig) -> plan::BudgetConfig {
    plan::BudgetConfig {
        window: b.window.get(),
        ceiling: b.ceiling.get(),
        target: b.target.get(),
        handoff: b.handoff.get(),
        stop: b.stop.get(),
    }
}

pub fn plan_budget_to_proto(b: plan::BudgetConfig) -> Result<proto::BudgetConfig, String> {
    let cfg = proto::BudgetConfig {
        window: PositiveInt::new(b.window).map_err(|e| e.to_owned())?,
        ceiling: PositiveInt::new(b.ceiling).map_err(|e| e.to_owned())?,
        target: PositiveInt::new(b.target).map_err(|e| e.to_owned())?,
        handoff: PositiveInt::new(b.handoff).map_err(|e| e.to_owned())?,
        stop: PositiveInt::new(b.stop).map_err(|e| e.to_owned())?,
    };
    cfg.validate().map_err(|e| e.to_owned())?;
    Ok(cfg)
}

pub fn proto_opt_val_to_plan(v: &ProviderOptionSelectionValue) -> plan::ProviderOptionSelectionValue {
    match v {
        ProviderOptionSelectionValue::String(s) => {
            plan::ProviderOptionSelectionValue::String(s.as_str().to_owned())
        }
        ProviderOptionSelectionValue::Boolean(b) => plan::ProviderOptionSelectionValue::Boolean(*b),
    }
}

pub fn plan_opt_val_to_proto(
    v: &plan::ProviderOptionSelectionValue,
) -> Result<ProviderOptionSelectionValue, String> {
    match v {
        plan::ProviderOptionSelectionValue::String(s) => Ok(ProviderOptionSelectionValue::String(
            TrimmedNonEmptyString::new(s.clone()).map_err(|e| e.to_owned())?,
        )),
        plan::ProviderOptionSelectionValue::Boolean(b) => {
            Ok(ProviderOptionSelectionValue::Boolean(*b))
        }
    }
}

pub fn proto_opt_sel_to_plan(s: &ProviderOptionSelection) -> plan::ProviderOptionSelection {
    plan::ProviderOptionSelection {
        id: s.id.as_str().to_owned(),
        value: proto_opt_val_to_plan(&s.value),
    }
}

pub fn plan_opt_sel_to_proto(
    s: &plan::ProviderOptionSelection,
) -> Result<ProviderOptionSelection, String> {
    Ok(ProviderOptionSelection {
        id: TrimmedNonEmptyString::new(s.id.clone()).map_err(|e| e.to_owned())?,
        value: plan_opt_val_to_proto(&s.value)?,
    })
}

pub fn proto_descriptor_to_plan(d: &ProviderOptionDescriptor) -> plan::ProviderOptionDescriptor {
    match d {
        ProviderOptionDescriptor::Select {
            id,
            label,
            description,
            options,
            current_value,
            prompt_injected_values,
            role,
        } => plan::ProviderOptionDescriptor::Select {
            id: id.as_str().to_owned(),
            label: label.as_str().to_owned(),
            description: description.as_ref().map(|v| v.as_str().to_owned()),
            options: options
                .iter()
                .map(|c| plan::ProviderOptionChoice {
                    id: c.id.as_str().to_owned(),
                    label: c.label.as_str().to_owned(),
                    description: c.description.as_ref().map(|v| v.as_str().to_owned()),
                    is_default: c.is_default,
                })
                .collect(),
            current_value: current_value.as_ref().map(|v| v.as_str().to_owned()),
            prompt_injected_values: prompt_injected_values
                .as_ref()
                .map(|vals| vals.iter().map(|v| v.as_str().to_owned()).collect()),
            role: role.map(|r| match r {
                SelectProviderOptionRole::Reasoning => plan::ProviderOptionRole::Reasoning,
                SelectProviderOptionRole::Mode => plan::ProviderOptionRole::Mode,
            }),
        },
        ProviderOptionDescriptor::Boolean {
            id,
            label,
            description,
            current_value,
            role,
        } => plan::ProviderOptionDescriptor::Boolean {
            id: id.as_str().to_owned(),
            label: label.as_str().to_owned(),
            description: description.as_ref().map(|v| v.as_str().to_owned()),
            current_value: *current_value,
            role: role.map(|r| match r {
                BooleanProviderOptionRole::Mode => plan::ProviderOptionRole::Mode,
            }),
        },
    }
}

pub fn plan_descriptor_to_proto(
    d: &plan::ProviderOptionDescriptor,
) -> Result<ProviderOptionDescriptor, String> {
    match d {
        plan::ProviderOptionDescriptor::Select {
            id,
            label,
            description,
            options,
            current_value,
            prompt_injected_values,
            role,
        } => Ok(ProviderOptionDescriptor::Select {
            id: TrimmedNonEmptyString::new(id.clone()).map_err(|e| e.to_owned())?,
            label: TrimmedNonEmptyString::new(label.clone()).map_err(|e| e.to_owned())?,
            description: description
                .as_ref()
                .map(|v| TrimmedNonEmptyString::new(v.clone()).map_err(|e| e.to_owned()))
                .transpose()?,
            options: options
                .iter()
                .map(|c| {
                    Ok(ProviderOptionChoice {
                        id: TrimmedNonEmptyString::new(c.id.clone()).map_err(|e| e.to_owned())?,
                        label: TrimmedNonEmptyString::new(c.label.clone())
                            .map_err(|e| e.to_owned())?,
                        description: c
                            .description
                            .as_ref()
                            .map(|v| {
                                TrimmedNonEmptyString::new(v.clone()).map_err(|e| e.to_owned())
                            })
                            .transpose()?,
                        is_default: c.is_default,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?,
            current_value: current_value
                .as_ref()
                .map(|v| TrimmedNonEmptyString::new(v.clone()).map_err(|e| e.to_owned()))
                .transpose()?,
            prompt_injected_values: prompt_injected_values
                .as_ref()
                .map(|vals| {
                    vals.iter()
                        .map(|v| TrimmedNonEmptyString::new(v.clone()).map_err(|e| e.to_owned()))
                        .collect::<Result<Vec<_>, String>>()
                })
                .transpose()?,
            role: role.map(|r| match r {
                plan::ProviderOptionRole::Reasoning => SelectProviderOptionRole::Reasoning,
                plan::ProviderOptionRole::Mode => SelectProviderOptionRole::Mode,
            }),
        }),
        plan::ProviderOptionDescriptor::Boolean {
            id,
            label,
            description,
            current_value,
            role,
        } => Ok(ProviderOptionDescriptor::Boolean {
            id: TrimmedNonEmptyString::new(id.clone()).map_err(|e| e.to_owned())?,
            label: TrimmedNonEmptyString::new(label.clone()).map_err(|e| e.to_owned())?,
            description: description
                .as_ref()
                .map(|v| TrimmedNonEmptyString::new(v.clone()).map_err(|e| e.to_owned()))
                .transpose()?,
            current_value: *current_value,
            role: role.and_then(|r| match r {
                plan::ProviderOptionRole::Mode => Some(BooleanProviderOptionRole::Mode),
                plan::ProviderOptionRole::Reasoning => None,
            }),
        }),
    }
}

pub fn proto_selection_to_plan(s: &ModelSelection) -> plan::ModelSelection {
    plan::ModelSelection {
        instance_id: s.instance_id.as_str().to_owned(),
        model: s.model.as_str().to_owned(),
        options: s
            .options
            .as_ref()
            .map(|opts| opts.0.iter().map(proto_opt_sel_to_plan).collect()),
    }
}

pub fn plan_selection_to_proto(s: &plan::ModelSelection) -> Result<ModelSelection, String> {
    let options = match &s.options {
        Some(opts) if !opts.is_empty() => {
            let converted = opts
                .iter()
                .map(plan_opt_sel_to_proto)
                .collect::<Result<Vec<_>, _>>()?;
            Some(ProviderOptionSelections(converted))
        }
        _ => None,
    };
    Ok(ModelSelection {
        instance_id: ProviderInstanceId::new(s.instance_id.clone()).map_err(|e| e.to_owned())?,
        model: TrimmedNonEmptyString::new(s.model.clone()).map_err(|e| e.to_owned())?,
        options,
    })
}

pub fn proto_routing_to_plan(ctx: &proto::RoutingContext) -> plan::RoutingContext {
    plan::RoutingContext {
        catalog: ctx
            .catalog
            .iter()
            .map(|m| plan::CatalogModel {
                instance_id: m.instance_id.as_str().to_owned(),
                model: m.model.as_str().to_owned(),
                option_descriptors: m
                    .option_descriptors
                    .iter()
                    .map(proto_descriptor_to_plan)
                    .collect(),
                default_options: m
                    .default_options
                    .as_ref()
                    .map(|opts| opts.iter().map(proto_opt_sel_to_plan).collect()),
                option_id: m.option_id.as_ref().map(|v| v.as_str().to_owned()),
                efforts: m
                    .efforts
                    .as_ref()
                    .map(|es| es.iter().map(|v| v.as_str().to_owned()).collect()),
                review_efforts: m
                    .review_efforts
                    .as_ref()
                    .map(|es| es.iter().map(|v| v.as_str().to_owned()).collect()),
            })
            .collect(),
        defaults: ctx
            .defaults
            .0
            .iter()
            .map(|p| plan::ModelRolePin {
                role: p.role.as_str().to_owned(),
                pin: [
                    p.pin.0.as_str().to_owned(),
                    p.pin.1.as_str().to_owned(),
                    p.pin.2.as_str().to_owned(),
                ],
            })
            .collect(),
        unavailable_roles: ctx.unavailable_roles.as_ref().map(|roles| {
            roles
                .iter()
                .map(|r| plan::UnavailableRole {
                    role: r.role.as_str().to_owned(),
                    effort: r.effort.as_str().to_owned(),
                })
                .collect()
        }),
        project_default: ctx.project_default.as_ref().map(proto_selection_to_plan),
        policy_required: ctx.policy_required,
        roles_revision: ctx.roles_revision as i64,
        policy_snapshot: ctx.policy_snapshot.clone(),
    }
}

pub fn plan_diag_code_to_proto(c: plan::ParseDiagnosticCode) -> proto::ParseDiagnosticCode {
    match c {
        plan::ParseDiagnosticCode::Format => proto::ParseDiagnosticCode::Format,
        plan::ParseDiagnosticCode::Incomplete => proto::ParseDiagnosticCode::Incomplete,
        plan::ParseDiagnosticCode::Limit => proto::ParseDiagnosticCode::Limit,
        plan::ParseDiagnosticCode::DuplicateId => proto::ParseDiagnosticCode::DuplicateId,
        plan::ParseDiagnosticCode::Dependency => proto::ParseDiagnosticCode::Dependency,
        plan::ParseDiagnosticCode::Cycle => proto::ParseDiagnosticCode::Cycle,
        plan::ParseDiagnosticCode::Stage => proto::ParseDiagnosticCode::Stage,
        plan::ParseDiagnosticCode::Ownership => proto::ParseDiagnosticCode::Ownership,
        plan::ParseDiagnosticCode::Glob => proto::ParseDiagnosticCode::Glob,
        plan::ParseDiagnosticCode::Conflict => proto::ParseDiagnosticCode::Conflict,
        plan::ParseDiagnosticCode::Budget => proto::ParseDiagnosticCode::Budget,
        plan::ParseDiagnosticCode::Summary => proto::ParseDiagnosticCode::Summary,
        plan::ParseDiagnosticCode::Role => proto::ParseDiagnosticCode::Role,
        plan::ParseDiagnosticCode::Effort => proto::ParseDiagnosticCode::Effort,
        plan::ParseDiagnosticCode::Fresh => proto::ParseDiagnosticCode::Fresh,
        plan::ParseDiagnosticCode::Policy => proto::ParseDiagnosticCode::Policy,
        plan::ParseDiagnosticCode::Stale => proto::ParseDiagnosticCode::Stale,
    }
}

pub fn plan_diagnostic_to_proto(d: &plan::ParseDiagnostic) -> proto::ParseDiagnostic {
    proto::ParseDiagnostic {
        code: plan_diag_code_to_proto(d.code),
        severity: match d.severity {
            plan::DiagnosticSeverity::Error => proto::ParseDiagnosticSeverity::Error,
            plan::DiagnosticSeverity::Warning => proto::ParseDiagnosticSeverity::Warning,
        },
        line: PositiveInt::new(d.line.max(1) as u64).expect("positive line"),
        column: PositiveInt::new(d.column.max(1) as u64).expect("positive col"),
        thread_id: d.thread_id.as_ref().and_then(|id| PlanThreadId::new(id).ok()),
        related_ids: d.related_ids.as_ref().map(|ids| {
            ids.iter()
                .filter_map(|id| PlanThreadId::new(id).ok())
                .collect()
        }),
        field: d.field.clone(),
        message: d.message.clone(),
        fix: d.fix.clone(),
    }
}

pub fn plan_assignment_to_proto(
    a: &plan::ModelRoleAssignment,
) -> Result<proto::ModelRoleAssignment, String> {
    if !a.fresh_context {
        return Err("ModelRoleAssignment requires freshContext = true".to_owned());
    }
    Ok(proto::ModelRoleAssignment {
        role: ModelRoleId::new(a.role.clone()).map_err(|e| e.to_owned())?,
        source: match a.source {
            plan::RoleAssignmentSource::Workspace => proto::ModelRoleAssignmentSource::Workspace,
            plan::RoleAssignmentSource::Plan => proto::ModelRoleAssignmentSource::Plan,
            plan::RoleAssignmentSource::Thread => proto::ModelRoleAssignmentSource::Thread,
        },
        selection: plan_selection_to_proto(&a.selection)?,
        effort: TrimmedNonEmptyString::new(a.effort.clone()).map_err(|e| e.to_owned())?,
        fresh_context: a.fresh_context,
    })
}

pub fn plan_thread_kind_to_proto(k: plan::ThreadKind) -> proto::ThreadKind {
    match k {
        plan::ThreadKind::Contract => proto::ThreadKind::Contract,
        plan::ThreadKind::Micro => proto::ThreadKind::Micro,
        plan::ThreadKind::Merge => proto::ThreadKind::Merge,
        plan::ThreadKind::Gate => proto::ThreadKind::Gate,
    }
}

pub fn proto_thread_kind_to_plan(k: proto::ThreadKind) -> plan::ThreadKind {
    match k {
        proto::ThreadKind::Contract => plan::ThreadKind::Contract,
        proto::ThreadKind::Micro => plan::ThreadKind::Micro,
        proto::ThreadKind::Merge => plan::ThreadKind::Merge,
        proto::ThreadKind::Gate => plan::ThreadKind::Gate,
    }
}

pub fn plan_section_to_proto(s: plan::PlanSection) -> proto::PlanSection {
    match s {
        plan::PlanSection::B => proto::PlanSection::B,
        plan::PlanSection::C => proto::PlanSection::C,
        plan::PlanSection::D => proto::PlanSection::D,
        plan::PlanSection::E => proto::PlanSection::E,
    }
}

pub fn proto_section_to_plan(s: proto::PlanSection) -> plan::PlanSection {
    match s {
        proto::PlanSection::B => plan::PlanSection::B,
        proto::PlanSection::C => plan::PlanSection::C,
        proto::PlanSection::D => plan::PlanSection::D,
        proto::PlanSection::E => plan::PlanSection::E,
    }
}

fn plan_span_to_proto(s: plan::SourceSpan) -> Result<proto::SourceSpan, String> {
    if s.start > s.end {
        return Err("SourceSpan start > end".to_owned());
    }
    Ok(proto::SourceSpan {
        start: s.start as u64,
        end: s.end as u64,
        line: PositiveInt::new(s.line.max(1) as u64).expect("positive line"),
    })
}

fn plan_pin_to_proto(p: &plan::Pin) -> Result<proto::Pin, String> {
    Ok((
        ProviderInstanceId::new(p[0].clone()).map_err(|e| e.to_owned())?,
        TrimmedNonEmptyString::new(p[1].clone()).map_err(|e| e.to_owned())?,
        TrimmedNonEmptyString::new(p[2].clone()).map_err(|e| e.to_owned())?,
    ))
}

fn plan_hint_to_proto(h: &plan::ModelHint) -> proto::ModelHint {
    proto::ModelHint {
        raw: h.raw.clone(),
        model: h.model.clone(),
        effort: h.effort.clone(),
        role: h.role.as_ref().and_then(|r| ModelRoleId::new(r).ok()),
    }
}

pub fn plan_graph_to_proto(graph: &plan::PlanGraph) -> Result<proto::ExecutionPlanGraph, String> {
    let doc = &graph.document;
    let mut roles = Vec::with_capacity(doc.roles.len());
    for pin in &doc.roles {
        roles.push(proto::ModelRolePin {
            role: ModelRoleId::new(pin.role.clone()).map_err(|e| e.to_owned())?,
            pin: plan_pin_to_proto(&pin.pin)?,
        });
    }
    let mut threads = Vec::with_capacity(doc.threads.len());
    for t in &doc.threads {
        threads.push(proto::ThreadNode {
            id: PlanThreadId::new(t.id.clone()).map_err(|e| e.to_owned())?,
            display_label: t.display_label.clone(),
            title: t.title.clone(),
            kind: plan_thread_kind_to_proto(t.kind),
            section: plan_section_to_proto(t.section),
            depends_on: t
                .depends_on
                .iter()
                .map(|id| PlanThreadId::new(id.clone()).map_err(|e| e.to_owned()))
                .collect::<Result<Vec<_>, _>>()?,
            owned_files: t.owned_files.clone(),
            read_only_refs: t.read_only_refs.clone(),
            est_peak_context: t.est_peak_context,
            run_why: t.run_why.clone(),
            review_why: t.review_why.clone(),
            prompt: t.prompt.clone(),
            declared_wave: t.declared_wave,
            run_role: ModelRoleId::new(t.run_role.clone()).map_err(|e| e.to_owned())?,
            review_role: ModelRoleId::new(t.review_role.clone()).map_err(|e| e.to_owned())?,
            run_hint: t.run_hint.as_ref().map(plan_hint_to_proto),
            review_hint: t.review_hint.as_ref().map(plan_hint_to_proto),
            run_model: t.run_model.as_ref().map(plan_pin_to_proto).transpose()?,
            review_model: t.review_model.as_ref().map(plan_pin_to_proto).transpose()?,
            review_fresh: t.review_fresh,
        });
    }
    if threads.len() != doc.source_map.threads.len() {
        return Err("sourceMap length does not match threads".to_owned());
    }
    let mut sm_threads = Vec::with_capacity(doc.source_map.threads.len());
    for sm in &doc.source_map.threads {
        let mut fields = std::collections::BTreeMap::new();
        for (k, v) in &sm.fields {
            fields.insert(k.clone(), plan_span_to_proto(*v)?);
        }
        sm_threads.push(proto::ThreadSourceMap {
            section: plan_span_to_proto(sm.section)?,
            header: plan_span_to_proto(sm.header)?,
            metadata: plan_span_to_proto(sm.metadata)?,
            prompt: plan_span_to_proto(sm.prompt)?,
            fields,
        });
    }
    let edges = graph
        .analysis
        .edges
        .iter()
        .map(|e| {
            Ok(proto::GraphEdge {
                from: PlanThreadId::new(e.from.clone()).map_err(|err| err.to_owned())?,
                to: PlanThreadId::new(e.to.clone()).map_err(|err| err.to_owned())?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let waves = graph
        .analysis
        .waves
        .iter()
        .map(|w| {
            w.iter()
                .map(|id| PlanThreadId::new(id.clone()).map_err(|err| err.to_owned()))
                .collect::<Result<Vec<_>, _>>()
        })
        .collect::<Result<Vec<_>, String>>()?;
    let critical_path = graph
        .analysis
        .critical_path
        .iter()
        .map(|id| PlanThreadId::new(id.clone()).map_err(|err| err.to_owned()))
        .collect::<Result<Vec<_>, String>>()?;
    let initial_frontier = graph
        .analysis
        .initial_frontier
        .iter()
        .map(|id| PlanThreadId::new(id.clone()).map_err(|err| err.to_owned()))
        .collect::<Result<Vec<_>, String>>()?;

    Ok(proto::ExecutionPlanGraph {
        document: proto::PlanDocument {
            title: doc.title.clone(),
            budget: plan_budget_to_proto(doc.budget)?,
            roles: proto::ModelRolePins(roles),
            threads,
            source_map: proto::PlanSourceMap {
                section_a: plan_span_to_proto(doc.source_map.section_a)?,
                threads: sm_threads,
            },
        },
        analysis: proto::GraphAnalysis {
            edges,
            waves,
            critical_path,
            max_parallelism: graph.analysis.max_parallelism as u64,
            initial_frontier,
        },
    })
}

pub fn plan_compiled_to_proto(
    compiled: &plan::CompiledExecutionPlan,
) -> Result<proto::CompiledExecutionPlan, String> {
    let mut threads = Vec::with_capacity(compiled.threads.len());
    for t in &compiled.threads {
        threads.push(proto::CompiledThread {
            id: PlanThreadId::new(t.id.clone()).map_err(|e| e.to_owned())?,
            display_label: t.display_label.clone(),
            title: t.title.clone(),
            kind: plan_thread_kind_to_proto(t.kind),
            section: plan_section_to_proto(t.section),
            depends_on: t
                .depends_on
                .iter()
                .map(|id| PlanThreadId::new(id.clone()).map_err(|e| e.to_owned()))
                .collect::<Result<Vec<_>, _>>()?,
            owned_files: t.owned_files.clone(),
            read_only_refs: t.read_only_refs.clone(),
            est_peak_context: t.est_peak_context,
            run_why: t.run_why.clone(),
            review_why: t.review_why.clone(),
            prompt: t.prompt.clone(),
            run: plan_assignment_to_proto(&t.run)?,
            review: plan_assignment_to_proto(&t.review)?,
        });
    }
    let out = proto::CompiledExecutionPlan {
        version: compiled.version,
        environment_id: EnvironmentId::new(compiled.environment_id.clone())
            .map_err(|e| e.to_owned())?,
        project_id: ProjectId::new(compiled.project_id.clone()).map_err(|e| e.to_owned())?,
        title: TrimmedNonEmptyString::new(compiled.title.clone()).map_err(|e| e.to_owned())?,
        budget: plan_budget_to_proto(compiled.budget)?,
        review_policy: proto::ReviewPolicy::v1(),
        handoff_max_words: compiled.handoff_max_words,
        threads,
        edges: compiled
            .edges
            .iter()
            .map(|e| {
                Ok(proto::GraphEdge {
                    from: PlanThreadId::new(e.from.clone()).map_err(|err| err.to_owned())?,
                    to: PlanThreadId::new(e.to.clone()).map_err(|err| err.to_owned())?,
                })
            })
            .collect::<Result<Vec<_>, String>>()?,
        waves: compiled
            .waves
            .iter()
            .map(|w| {
                w.iter()
                    .map(|id| PlanThreadId::new(id.clone()).map_err(|err| err.to_owned()))
                    .collect::<Result<Vec<_>, _>>()
            })
            .collect::<Result<Vec<_>, String>>()?,
        critical_path: compiled
            .critical_path
            .iter()
            .map(|id| PlanThreadId::new(id.clone()).map_err(|err| err.to_owned()))
            .collect::<Result<Vec<_>, String>>()?,
        max_parallelism: compiled.max_parallelism as u64,
        initial_frontier: compiled
            .initial_frontier
            .iter()
            .map(|id| PlanThreadId::new(id.clone()).map_err(|err| err.to_owned()))
            .collect::<Result<Vec<_>, String>>()?,
        roles_revision: compiled.roles_revision,
        policy_snapshot: compiled.policy_snapshot.clone(),
    };
    out.validate().map_err(|e| e.to_owned())?;
    Ok(out)
}

pub fn proto_compiled_to_plan(
    compiled: &proto::CompiledExecutionPlan,
) -> plan::CompiledExecutionPlan {
    plan::CompiledExecutionPlan {
        version: compiled.version,
        environment_id: compiled.environment_id.as_str().to_owned(),
        project_id: compiled.project_id.as_str().to_owned(),
        title: compiled.title.as_str().to_owned(),
        budget: proto_budget_to_plan(compiled.budget),
        review_policy: plan::ReviewPolicy::canonical(),
        handoff_max_words: compiled.handoff_max_words,
        threads: compiled
            .threads
            .iter()
            .map(|t| plan::CompiledThread {
                id: t.id.as_str().to_owned(),
                display_label: t.display_label.clone(),
                title: t.title.clone(),
                kind: proto_thread_kind_to_plan(t.kind),
                section: proto_section_to_plan(t.section),
                depends_on: t.depends_on.iter().map(|id| id.as_str().to_owned()).collect(),
                owned_files: t.owned_files.clone(),
                read_only_refs: t.read_only_refs.clone(),
                est_peak_context: t.est_peak_context,
                run_why: t.run_why.clone(),
                review_why: t.review_why.clone(),
                prompt: t.prompt.clone(),
                run: plan::ModelRoleAssignment {
                    role: t.run.role.as_str().to_owned(),
                    source: match t.run.source {
                        proto::ModelRoleAssignmentSource::Workspace => {
                            plan::RoleAssignmentSource::Workspace
                        }
                        proto::ModelRoleAssignmentSource::Plan => plan::RoleAssignmentSource::Plan,
                        proto::ModelRoleAssignmentSource::Thread => {
                            plan::RoleAssignmentSource::Thread
                        }
                    },
                    selection: proto_selection_to_plan(&t.run.selection),
                    effort: t.run.effort.as_str().to_owned(),
                    fresh_context: t.run.fresh_context,
                },
                review: plan::ModelRoleAssignment {
                    role: t.review.role.as_str().to_owned(),
                    source: match t.review.source {
                        proto::ModelRoleAssignmentSource::Workspace => {
                            plan::RoleAssignmentSource::Workspace
                        }
                        proto::ModelRoleAssignmentSource::Plan => plan::RoleAssignmentSource::Plan,
                        proto::ModelRoleAssignmentSource::Thread => {
                            plan::RoleAssignmentSource::Thread
                        }
                    },
                    selection: proto_selection_to_plan(&t.review.selection),
                    effort: t.review.effort.as_str().to_owned(),
                    fresh_context: t.review.fresh_context,
                },
            })
            .collect(),
        edges: compiled
            .edges
            .iter()
            .map(|e| plan::DependencyEdge {
                from: e.from.as_str().to_owned(),
                to: e.to.as_str().to_owned(),
            })
            .collect(),
        waves: compiled
            .waves
            .iter()
            .map(|w| w.iter().map(|id| id.as_str().to_owned()).collect())
            .collect(),
        critical_path: compiled
            .critical_path
            .iter()
            .map(|id| id.as_str().to_owned())
            .collect(),
        max_parallelism: compiled.max_parallelism as usize,
        initial_frontier: compiled
            .initial_frontier
            .iter()
            .map(|id| id.as_str().to_owned())
            .collect(),
        roles_revision: compiled.roles_revision,
        policy_snapshot: compiled.policy_snapshot.clone(),
    }
}
