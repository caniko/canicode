use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use canicode_protocol::execution_plans::DeclaredPhase;

use crate::grammar::{
    DependencyEdge, DiagnosticSeverity, GraphAnalysis, ParseDiagnostic, ParseDiagnosticCode,
    PlanDocument, PlanThreadId, ThreadKind, ThreadSourceMap, dependency_field, is_contract_id,
    is_gate_id, is_integration_id,
};
use crate::scan::PlanHeaders;

pub type WaveLayer = Vec<PlanThreadId>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FrontierStatus {
    Pending,
    Running,
    Passed,
    Failed,
    Blocked,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SolvedDag {
    pub analysis: GraphAnalysis,
    pub diagnostics: Vec<ParseDiagnostic>,
}

fn id_group(id: &str) -> u8 {
    if is_contract_id(id) {
        0
    } else if is_integration_id(id) {
        2
    } else if is_gate_id(id) {
        3
    } else {
        1
    }
}

pub fn compare_ids(a: &str, b: &str) -> Ordering {
    id_group(a)
        .cmp(&id_group(b))
        .then_with(|| a.len().cmp(&b.len()))
        .then_with(|| a.cmp(b))
}

struct Vertex {
    id: PlanThreadId,
    kind: ThreadKind,
    source: ThreadSourceMap,
    inputs: Vec<PlanThreadId>,
    input_set: HashSet<PlanThreadId>,
    children: Vec<usize>,
    remaining: usize,
    ancestors: BTreeSet<PlanThreadId>,
    descendants: BTreeSet<PlanThreadId>,
    length: usize,
    successor: Option<usize>,
}

fn dag_diagnostic(
    section_a_line: usize,
    node: Option<(&str, &ThreadSourceMap)>,
    code: ParseDiagnosticCode,
    message: String,
    fix: String,
    related_ids: Vec<PlanThreadId>,
    severity: DiagnosticSeverity,
) -> ParseDiagnostic {
    let is_dep = matches!(
        code,
        ParseDiagnosticCode::Dependency | ParseDiagnosticCode::Cycle
    );
    let source = node.map(|(_, s)| s);
    let field = dependency_field(source.map(|s| &s.fields));
    let span = if is_dep {
        source.map(|s| s.fields.get(field).copied().unwrap_or(s.metadata))
    } else {
        source.map(|s| s.header)
    };
    ParseDiagnostic {
        code,
        severity,
        message,
        fix,
        related_ids: Some(related_ids),
        line: span.map_or(section_a_line, |s| s.line),
        column: 1,
        thread_id: node.map(|(id, _)| id.to_string()),
        field: is_dep.then(|| field.to_string()),
    }
}

fn level(nodes: &mut [Vertex]) -> Vec<Vec<usize>> {
    let mut layers = Vec::new();
    let mut ready: Vec<usize> = (0..nodes.len())
        .filter(|&i| nodes[i].remaining == 0)
        .collect();
    while !ready.is_empty() {
        let mut next: Vec<usize> = Vec::new();
        for &idx in &ready {
            let children = nodes[idx].children.clone();
            for child in children {
                nodes[child].remaining -= 1;
                if nodes[child].remaining == 0 {
                    next.push(child);
                }
            }
        }
        layers.push(ready);
        next.sort_by(|&a, &b| compare_ids(&nodes[a].id, &nodes[b].id));
        ready = next;
    }
    layers
}

fn longest_path(nodes: &mut [Vertex], layers: &[Vec<usize>]) -> Vec<PlanThreadId> {
    let mut start: Option<usize> = None;
    for layer in layers.iter().rev() {
        for &idx in layer {
            nodes[idx].length = 1;
            nodes[idx].successor = None;
            let children = nodes[idx].children.clone();
            for child in children {
                let child_len = nodes[child].length;
                if child_len >= nodes[idx].length {
                    nodes[idx].length = child_len + 1;
                    nodes[idx].successor = Some(child);
                }
            }
            let replace = match start {
                None => true,
                Some(cur) => nodes[idx].length > nodes[cur].length,
            };
            if replace {
                start = Some(idx);
            }
        }
    }
    let mut path = Vec::new();
    let mut current = start;
    while let Some(idx) = current {
        path.push(nodes[idx].id.clone());
        current = nodes[idx].successor;
    }
    path
}

fn cyclic_components(nodes: &[Vertex], blocked: &[usize]) -> Vec<Vec<usize>> {
    let mut index_map: HashMap<usize, usize> = HashMap::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut active: HashSet<usize> = HashSet::new();
    let mut components: Vec<Vec<usize>> = Vec::new();

    fn visit(
        node_idx: usize,
        nodes: &[Vertex],
        index_map: &mut HashMap<usize, usize>,
        stack: &mut Vec<usize>,
        active: &mut HashSet<usize>,
        components: &mut Vec<Vec<usize>>,
    ) -> usize {
        let position = index_map.len();
        index_map.insert(node_idx, position);
        stack.push(node_idx);
        active.insert(node_idx);
        let mut low = position;
        for &child in &nodes[node_idx].children {
            if let Some(&seen) = index_map.get(&child) {
                if active.contains(&child) {
                    low = low.min(seen);
                }
            } else {
                let child_low = visit(child, nodes, index_map, stack, active, components);
                low = low.min(child_low);
            }
        }
        if low == position {
            let mut component = Vec::new();
            loop {
                let member = stack.pop().expect("non-empty tarjan stack");
                active.remove(&member);
                component.push(member);
                if member == node_idx {
                    break;
                }
            }
            if component.len() > 1 || nodes[node_idx].input_set.contains(&nodes[node_idx].id) {
                component.sort_by(|&a, &b| compare_ids(&nodes[a].id, &nodes[b].id));
                components.push(component);
            }
        }
        low
    }

    for &idx in blocked {
        if !index_map.contains_key(&idx) {
            visit(
                idx,
                nodes,
                &mut index_map,
                &mut stack,
                &mut active,
                &mut components,
            );
        }
    }
    components
}

fn cycle_path(nodes: &[Vertex], component: &[usize]) -> Vec<PlanThreadId> {
    let first = component[0];
    let mut unvisited: HashSet<usize> = component.iter().copied().collect();
    let mut path: Vec<PlanThreadId> = Vec::new();

    fn walk(
        idx: usize,
        first: usize,
        comp_len: usize,
        nodes: &[Vertex],
        unvisited: &mut HashSet<usize>,
        path: &mut Vec<PlanThreadId>,
    ) -> bool {
        unvisited.remove(&idx);
        path.push(nodes[idx].id.clone());
        for &child in &nodes[idx].children {
            if child == first && (idx != first || comp_len == 1) {
                return true;
            }
            if unvisited.contains(&child)
                && walk(child, first, comp_len, nodes, unvisited, path)
            {
                return true;
            }
        }
        path.pop();
        false
    }

    walk(
        first,
        first,
        component.len(),
        nodes,
        &mut unvisited,
        &mut path,
    );
    path.push(nodes[first].id.clone());
    path
}

fn compute_reachability(nodes: &mut [Vertex]) {
    let mut stack: Vec<usize> = Vec::new();
    for root in 0..nodes.len() {
        let root_id = nodes[root].id.clone();
        stack.push(root);
        while let Some(cur) = stack.pop() {
            let children = nodes[cur].children.clone();
            for child in children {
                if child == root {
                    continue;
                }
                let child_id = nodes[child].id.clone();
                if nodes[root].descendants.contains(&child_id) {
                    continue;
                }
                nodes[root].descendants.insert(child_id);
                nodes[child].ancestors.insert(root_id.clone());
                stack.push(child);
            }
        }
    }
}

fn width(nodes: &[Vertex], subset: &[usize]) -> usize {
    let eligible: HashSet<&str> = subset.iter().map(|&i| nodes[i].id.as_str()).collect();
    let mut matched: HashMap<String, usize> = HashMap::new();
    let mut seen: HashSet<String> = HashSet::new();

    fn augment(
        node_idx: usize,
        nodes: &[Vertex],
        eligible: &HashSet<&str>,
        matched: &mut HashMap<String, usize>,
        seen: &mut HashSet<String>,
    ) -> bool {
        for desc_id in &nodes[node_idx].descendants {
            if !eligible.contains(desc_id.as_str()) || seen.contains(desc_id) {
                continue;
            }
            seen.insert(desc_id.clone());
            let can_take = match matched.get(desc_id).copied() {
                None => true,
                Some(prev) => augment(prev, nodes, eligible, matched, seen),
            };
            if can_take {
                matched.insert(desc_id.clone(), node_idx);
                return true;
            }
        }
        false
    }

    for &idx in subset {
        seen.clear();
        augment(idx, nodes, &eligible, &mut matched, &mut seen);
    }
    subset.len() - matched.len()
}

fn validate_stages(
    nodes: &[Vertex],
    micro_width: usize,
    section_a_line: usize,
    diagnostics: &mut Vec<ParseDiagnostic>,
) {
    if let Some(contract_idx) = nodes
        .iter()
        .position(|n| is_contract_id(&n.id) || n.kind == ThreadKind::Contract)
    {
        let contract = &nodes[contract_idx];
        let outside: Vec<PlanThreadId> = nodes
            .iter()
            .enumerate()
            .filter(|&(i, n)| i != contract_idx && !n.ancestors.contains(&contract.id))
            .map(|(_, n)| n.id.clone())
            .collect();
        let extra_contract = nodes
            .iter()
            .enumerate()
            .any(|(i, n)| i != contract_idx && n.kind == ThreadKind::Contract);
        if !is_contract_id(&contract.id)
            || contract.kind != ThreadKind::Contract
            || !contract.inputs.is_empty()
            || extra_contract
            || !outside.is_empty()
        {
            diagnostics.push(dag_diagnostic(
                section_a_line,
                Some((&contract.id, &contract.source)),
                ParseDiagnosticCode::Stage,
                "T0 must be the sole contract root and precede every other thread.".to_string(),
                "Make T0 a contract with no dependencies and connect every branch to it."
                    .to_string(),
                outside,
                DiagnosticSeverity::Error,
            ));
        }
    }

    let gates: Vec<usize> = nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind == ThreadKind::Gate)
        .map(|(i, _)| i)
        .collect();
    let gate = gates.first().copied().map(|i| &nodes[i]);
    if gates.len() != 1 || gate.is_none_or(|g| !is_gate_id(&g.id)) {
        diagnostics.push(dag_diagnostic(
            section_a_line,
            gate.map(|g| (g.id.as_str(), &g.source)),
            ParseDiagnosticCode::Stage,
            "Expected exactly one gate named FINAL.".to_string(),
            "Add a single FINAL gate.".to_string(),
            gates.iter().map(|&i| nodes[i].id.clone()).collect(),
            DiagnosticSeverity::Error,
        ));
    } else if let Some(gate_node) = gate {
        let gate_idx = gates[0];
        if !gate_node.children.is_empty() || gate_node.ancestors.len() != nodes.len() - 1 {
            let unreachable: Vec<PlanThreadId> = nodes
                .iter()
                .enumerate()
                .filter(|&(i, n)| i != gate_idx && !gate_node.ancestors.contains(&n.id))
                .map(|(_, n)| n.id.clone())
                .collect();
            diagnostics.push(dag_diagnostic(
                section_a_line,
                Some((&gate_node.id, &gate_node.source)),
                ParseDiagnosticCode::Stage,
                "FINAL must be terminal and reachable from every other thread.".to_string(),
                "Make FINAL depend on all terminal branches and remove its outgoing edges."
                    .to_string(),
                unreachable,
                DiagnosticSeverity::Error,
            ));
        }
    }

    if micro_width <= 4 {
        return;
    }

    let micros: Vec<usize> = nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind == ThreadKind::Micro)
        .map(|(i, _)| i)
        .collect();
    let merges: Vec<usize> = nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind == ThreadKind::Merge)
        .map(|(i, _)| i)
        .collect();
    let five = micros.len() == 5;
    let five_fix = "Use two groups of three with one shared read-only input.";
    let mut coverage: HashMap<&str, usize> = micros
        .iter()
        .map(|&i| (nodes[i].id.as_str(), 0usize))
        .collect();

    for &merge_idx in &merges {
        let merge = &nodes[merge_idx];
        let inputs: Vec<PlanThreadId> = merge
            .inputs
            .iter()
            .filter(|id| coverage.contains_key(id.as_str()))
            .cloned()
            .collect();
        let max_allowed = if five { 3 } else { 4 };
        if inputs.len() < 3 || inputs.len() > max_allowed {
            diagnostics.push(dag_diagnostic(
                section_a_line,
                Some((&merge.id, &merge.source)),
                ParseDiagnosticCode::Stage,
                format!("{} has {} micro inputs.", merge.id, inputs.len()),
                if five {
                    five_fix.to_string()
                } else {
                    "Give each merge three or four direct micro inputs.".to_string()
                },
                inputs.clone(),
                DiagnosticSeverity::Error,
            ));
        }
        for id in &inputs {
            if let Some(count) = coverage.get_mut(id.as_str()) {
                *count += 1;
            }
        }
    }

    let irregular: Vec<usize> = micros
        .iter()
        .copied()
        .filter(|&i| coverage.get(nodes[i].id.as_str()).copied() != Some(1))
        .collect();
    let shared_five = five
        && merges.len() == 2
        && irregular.len() == 1
        && coverage.get(nodes[irregular[0]].id.as_str()).copied() == Some(2);
    if !irregular.is_empty() && !shared_five {
        diagnostics.push(dag_diagnostic(
            section_a_line,
            gate.map(|g| (g.id.as_str(), &g.source)),
            ParseDiagnosticCode::Stage,
            format!("Micro width {micro_width} requires complete subsystem merge coverage."),
            if five {
                five_fix.to_string()
            } else {
                "Assign each micro thread to exactly one merge.".to_string()
            },
            irregular.iter().map(|&i| nodes[i].id.clone()).collect(),
            DiagnosticSeverity::Error,
        ));
    }
}

pub fn solve_dag(document: &PlanDocument) -> SolvedDag {
    analyze(document, None)
}

pub(crate) struct DeclaredDag<'a> {
    pub analysis: GraphAnalysis,
    pub membership: HashMap<&'a str, &'a DeclaredPhase>,
}

pub(crate) fn solve_declared_dag<'a>(
    document: &PlanDocument,
    headers: &'a PlanHeaders,
) -> Result<DeclaredDag<'a>, Vec<ParseDiagnostic>> {
    let SolvedDag {
        analysis,
        mut diagnostics,
    } = analyze(document, Some(&headers.declared_phases));
    let line = document.source_map.section_a.line;
    let mut membership = HashMap::with_capacity(document.threads.len());
    let mut phase_ids = HashSet::with_capacity(headers.declared_phases.len());
    let mut previous = None;
    for phase in &headers.declared_phases {
        let phase_line = headers
            .phase_spans
            .get(&phase.phase_id)
            .map_or(line, |s| s.line);
        if phase.thread_ids.is_empty() {
            diagnostics.push(dag_diagnostic(
                phase_line,
                None,
                ParseDiagnosticCode::Stage,
                format!("Phase {} has no threads.", phase.phase_id),
                "Add a thread or remove the empty phase.".into(),
                Vec::new(),
                DiagnosticSeverity::Error,
            ));
        }
        if !phase_ids.insert(&phase.phase_id) || previous.is_some_and(|n| n >= phase.ordinal) {
            diagnostics.push(dag_diagnostic(
                phase_line,
                None,
                ParseDiagnosticCode::Stage,
                format!(
                    "Duplicate or out-of-order phase {} ({}).",
                    phase.phase_id, phase.ordinal
                ),
                "Use unique phase IDs and increasing ordinals in declaration order.".into(),
                Vec::new(),
                DiagnosticSeverity::Error,
            ));
        }
        previous = Some(phase.ordinal);
        for id in &phase.thread_ids {
            if !analysis.fan_in.contains_key(id) || membership.insert(id.as_str(), phase).is_some()
            {
                diagnostics.push(dag_diagnostic(
                    phase_line,
                    None,
                    ParseDiagnosticCode::Stage,
                    format!("Unknown or repeated thread {id} in phase {}.", phase.phase_id),
                    "List each declared thread in exactly one phase.".into(),
                    vec![id.clone()],
                    DiagnosticSeverity::Error,
                ));
            }
        }
    }

    for (index, thread) in document.threads.iter().enumerate() {
        let node = Some((thread.id.as_str(), &document.source_map.threads[index]));
        let Some(phase) = membership.get(thread.id.as_str()) else {
            diagnostics.push(dag_diagnostic(
                line,
                node,
                ParseDiagnosticCode::Stage,
                format!("{} is outside every declared phase.", thread.id),
                "Place this thread in exactly one declared phase.".into(),
                Vec::new(),
                DiagnosticSeverity::Error,
            ));
            continue;
        };
        for dep in &thread.depends_on {
            if let Some(parent) = membership.get(dep.as_str())
                && parent.ordinal > phase.ordinal
            {
                diagnostics.push(dag_diagnostic(
                    line,
                    node,
                    ParseDiagnosticCode::Dependency,
                    format!(
                        "Phase-order inversion: {} in {} depends on {dep} in later phase {}.",
                        thread.id, phase.phase_id, parent.phase_id
                    ),
                    "Move the dependency to this or an earlier phase, or remove the edge.".into(),
                    vec![dep.clone()],
                    DiagnosticSeverity::Error,
                ));
            }
        }
    }
    if diagnostics
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error)
    {
        return Err(diagnostics);
    }

    Ok(DeclaredDag {
        analysis,
        membership,
    })
}

fn analyze(document: &PlanDocument, phases: Option<&[DeclaredPhase]>) -> SolvedDag {
    let mut diagnostics: Vec<ParseDiagnostic> = Vec::new();
    let section_a_line = document.source_map.section_a.line;

    let mut by_id: HashMap<PlanThreadId, usize> = HashMap::new();
    let mut raw_nodes: Vec<Vertex> = Vec::new();

    for (i, thread) in document.threads.iter().enumerate() {
        let source = &document.source_map.threads[i];
        let idx = if let Some(&existing_idx) = by_id.get(&thread.id) {
            diagnostics.push(dag_diagnostic(
                section_a_line,
                Some((&thread.id, source)),
                ParseDiagnosticCode::DuplicateId,
                format!("Duplicate thread {}.", thread.id),
                "Give each thread a unique ID.".to_string(),
                Vec::new(),
                DiagnosticSeverity::Error,
            ));
            existing_idx
        } else {
            let new_idx = raw_nodes.len();
            raw_nodes.push(Vertex {
                id: thread.id.clone(),
                kind: thread.kind,
                source: source.clone(),
                inputs: Vec::new(),
                input_set: HashSet::new(),
                children: Vec::new(),
                remaining: 0,
                ancestors: BTreeSet::new(),
                descendants: BTreeSet::new(),
                length: 0,
                successor: None,
            });
            by_id.insert(thread.id.clone(), new_idx);
            new_idx
        };

        for from in &thread.depends_on {
            if raw_nodes[idx].input_set.contains(from) {
                diagnostics.push(dag_diagnostic(
                    section_a_line,
                    Some((&thread.id, source)),
                    ParseDiagnosticCode::Dependency,
                    format!("Repeated dependency {from} -> {}.", thread.id),
                    "List each dependency only once.".to_string(),
                    vec![from.clone()],
                    DiagnosticSeverity::Warning,
                ));
                if phases.is_none() {
                    continue;
                }
            } else {
                raw_nodes[idx].input_set.insert(from.clone());
            }
            raw_nodes[idx].inputs.push(from.clone());
        }
    }

    raw_nodes.sort_by(|a, b| compare_ids(&a.id, &b.id));
    let mut nodes = raw_nodes;
    let index_by_id: HashMap<PlanThreadId, usize> = nodes
        .iter()
        .enumerate()
        .map(|(i, n)| (n.id.clone(), i))
        .collect();

    // Only the v1 grammar implies a contract root and fixed merge stages.
    let has_contract = phases.is_none() && nodes.first().is_some_and(|n| is_contract_id(&n.id));
    let mut edges: Vec<DependencyEdge> = Vec::new();
    for node_idx in 0..nodes.len() {
        let mut remaining = nodes[node_idx].inputs.len();
        if has_contract && !is_contract_id(&nodes[node_idx].id) && remaining == 0 {
            remaining = 1;
        }
        nodes[node_idx].remaining = remaining;

        let mut sorted_inputs = nodes[node_idx].inputs.clone();
        sorted_inputs.sort_by(|a, b| compare_ids(a, b));
        let to_id = nodes[node_idx].id.clone();

        for from in sorted_inputs {
            edges.push(DependencyEdge {
                from: from.clone(),
                to: to_id.clone(),
            });
            match index_by_id.get(&from).copied() {
                None => {
                    diagnostics.push(dag_diagnostic(
                        section_a_line,
                        Some((&nodes[node_idx].id, &nodes[node_idx].source)),
                        ParseDiagnosticCode::Dependency,
                        format!("Unknown dependency {from}."),
                        "Use the ID of another declared thread.".to_string(),
                        vec![from],
                        DiagnosticSeverity::Error,
                    ));
                }
                Some(parent_idx) => {
                    if parent_idx == node_idx {
                        diagnostics.push(dag_diagnostic(
                            section_a_line,
                            Some((&nodes[node_idx].id, &nodes[node_idx].source)),
                            ParseDiagnosticCode::Dependency,
                            format!("{} depends on itself.", nodes[node_idx].id),
                            "Use the ID of another declared thread.".to_string(),
                            vec![from],
                            DiagnosticSeverity::Error,
                        ));
                    }
                    nodes[parent_idx].children.push(node_idx);
                }
            }
        }
    }

    let layers = level(&mut nodes);
    let dag_layers: Vec<WaveLayer> = layers
        .iter()
        .map(|layer| layer.iter().map(|&i| nodes[i].id.clone()).collect())
        .collect();
    let blocked_indices: Vec<usize> = (0..nodes.len())
        .filter(|&i| nodes[i].remaining > 0)
        .collect();
    let components = cyclic_components(&nodes, &blocked_indices);
    let cycles: Vec<Vec<PlanThreadId>> = components
        .iter()
        .map(|comp| cycle_path(&nodes, comp))
        .collect();

    for path in &cycles {
        let first_idx = index_by_id.get(&path[0]).copied();
        let node_ref = first_idx.map(|i| (nodes[i].id.as_str(), &nodes[i].source));
        diagnostics.push(dag_diagnostic(
            section_a_line,
            node_ref,
            ParseDiagnosticCode::Cycle,
            format!("Dependency cycle: {}.", path.join(" -> ")),
            "Remove a dependency in this cycle.".to_string(),
            path.clone(),
            DiagnosticSeverity::Error,
        ));
    }

    compute_reachability(&mut nodes);
    let scheduled: Vec<usize> = if blocked_indices.is_empty() {
        (0..nodes.len()).collect()
    } else {
        (0..nodes.len())
            .filter(|&i| nodes[i].remaining == 0)
            .collect()
    };
    let max_parallelism = width(&nodes, &scheduled);
    let micros: Vec<usize> = scheduled
        .iter()
        .copied()
        .filter(|&i| nodes[i].kind == ThreadKind::Micro)
        .collect();
    let max_micro_parallelism = if micros.len() == scheduled.len() {
        max_parallelism
    } else {
        width(&nodes, &micros)
    };

    if phases.is_none() {
        validate_stages(&nodes, max_micro_parallelism, section_a_line, &mut diagnostics);
    }

    let critical_path = longest_path(&mut nodes, &layers);
    let initial_frontier = match phases {
        Some(phases) => phases
            .iter()
            .find(|phase| !phase.thread_ids.is_empty())
            .into_iter()
            .flat_map(|phase| &phase.thread_ids)
            .filter(|id| {
                index_by_id
                    .get(*id)
                    .is_some_and(|&i| nodes[i].inputs.is_empty())
            })
            .cloned()
            .collect(),
        None => dag_layers.first().cloned().unwrap_or_default(),
    };
    let blocked: Vec<PlanThreadId> = blocked_indices
        .iter()
        .map(|&i| nodes[i].id.clone())
        .collect();
    let mut cycle_members: Vec<PlanThreadId> = components
        .iter()
        .flat_map(|comp| comp.iter().map(|&i| nodes[i].id.clone()))
        .collect();
    cycle_members.sort_by(|a, b| compare_ids(a, b));

    let ancestors: BTreeMap<PlanThreadId, BTreeSet<PlanThreadId>> = nodes
        .iter()
        .map(|n| (n.id.clone(), n.ancestors.clone()))
        .collect();
    let descendants: BTreeMap<PlanThreadId, BTreeSet<PlanThreadId>> = nodes
        .iter()
        .map(|n| (n.id.clone(), n.descendants.clone()))
        .collect();
    let fan_in: BTreeMap<PlanThreadId, usize> = nodes
        .iter()
        .map(|n| (n.id.clone(), n.inputs.len()))
        .collect();
    let fan_out: BTreeMap<PlanThreadId, usize> = nodes
        .iter()
        .map(|n| (n.id.clone(), n.children.len()))
        .collect();

    SolvedDag {
        analysis: GraphAnalysis {
            edges,
            waves: dag_layers,
            critical_path,
            max_parallelism,
            initial_frontier,
            blocked,
            cycles,
            cycle_members,
            ancestors,
            descendants,
            fan_in,
            fan_out,
            max_micro_parallelism,
        },
        diagnostics,
    }
}

pub fn runnable_frontier(
    thread_ids: &[PlanThreadId],
    edges: &[DependencyEdge],
    state: &HashMap<PlanThreadId, FrontierStatus>,
) -> Vec<PlanThreadId> {
    let mut inputs_passed: HashMap<&str, bool> = HashMap::new();
    for edge in edges {
        if inputs_passed.get(edge.to.as_str()).copied() != Some(false) {
            let passed = state.get(&edge.from).copied() == Some(FrontierStatus::Passed);
            inputs_passed.insert(edge.to.as_str(), passed);
        }
    }
    let has_contract = thread_ids.iter().any(|id| is_contract_id(id));
    let mut ready_set: HashSet<&str> = HashSet::new();
    for id in thread_ids {
        let is_pending = state.get(id).copied() == Some(FrontierStatus::Pending);
        let deps_ok = inputs_passed
            .get(id.as_str())
            .copied()
            .unwrap_or(!has_contract || is_contract_id(id));
        if is_pending && deps_ok {
            ready_set.insert(id.as_str());
        }
    }
    let mut ready: Vec<PlanThreadId> = ready_set.into_iter().map(str::to_string).collect();
    ready.sort_by(|a, b| compare_ids(a, b));
    ready
}
