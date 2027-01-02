//! World coordinates. DAG layers order rows inside a phase, never the phases themselves.
use std::collections::{BTreeMap, BTreeSet};

use canicode_protocol::execution_plans::CompiledRunPlan;
use canicode_protocol::execution_runs::{ExecutionRun, ExternalGateStatus, PhaseRuntimeStatus};
use canicode_protocol::p5::ExecutionNodeStatus;

const COLUMNS: usize = 4;
const CARD: f32 = 216.;
const HEIGHT: f32 = 68.;
const GAP: f32 = 32.;
const HEADER: f32 = 44.;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl Rect {
    pub fn contains(self, [x, y]: [f32; 2]) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeStatus {
    Pending,
    Running,
    Approved,
    Failed,
    Interrupted,
    Blocked,
    GateBlocked,
    BarrierBlocked,
    Gate(ExternalGateStatus),
}

#[derive(Debug)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub status: NodeStatus,
    pub critical: bool,
    pub phase: Option<usize>,
    pub bounds: Rect,
    human_only: bool,
    row: usize,
}

#[derive(Debug)]
pub struct Lane {
    pub id: String,
    pub label: String,
    pub bounds: Rect,
    pub status: PhaseRuntimeStatus,
    pub counter: String,
    pub halted_by: Option<String>,
    pub blocked: bool,
    pub collapsed: bool,
    rows: usize,
    count: usize,
}

impl Lane {
    pub fn header(&self) -> Rect {
        Rect {
            height: HEADER,
            ..self.bounds
        }
    }
}

#[derive(Debug)]
pub struct Edge {
    pub from: usize,
    pub to: usize,
    pub critical: bool,
    track: f32,
    inlet: f32,
}

#[derive(Debug)]
pub struct GraphLayout {
    pub lanes: Vec<Lane>,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub size: [f32; 2],
    leading_rows: usize,
}

impl GraphLayout {
    pub fn new(compiled: &CompiledRunPlan) -> Self {
        let plan = &compiled.plan;
        let layers: BTreeMap<_, _> = plan
            .dag_layers()
            .iter()
            .enumerate()
            .flat_map(|(i, layer)| layer.iter().map(move |id| (id.as_str(), i)))
            .collect();
        let titles: BTreeMap<_, _> = plan
            .threads
            .iter()
            .map(|t| (t.id.as_str(), &t.title))
            .collect();
        let critical: BTreeSet<_> = plan.critical_path.iter().map(|id| id.as_str()).collect();
        let chain: BTreeSet<_> = plan
            .critical_path
            .windows(2)
            .map(|pair| (pair[0].as_str(), pair[1].as_str()))
            .collect();
        let mut phases: Vec<_> = compiled.declared_phases.iter().collect();
        phases.sort_unstable_by_key(|p| p.ordinal);
        let mut nodes = Vec::with_capacity(titles.len() + compiled.external_gates.len());
        let mut lanes = Vec::with_capacity(phases.len());
        let mut columns = 3;
        for (i, gate) in compiled.external_gates.iter().enumerate() {
            columns = columns.max(i % COLUMNS + 1);
            nodes.push(Node {
                id: gate.gate_id.clone(),
                label: gate.label.clone(),
                status: NodeStatus::Gate(ExternalGateStatus::Pending),
                critical: false,
                phase: None,
                bounds: card(i % COLUMNS),
                human_only: gate.human_only,
                row: i / COLUMNS,
            });
        }
        let mut leading_rows = nodes.len().div_ceil(COLUMNS);
        // Legacy plans without declarations have a bare DAG, not synthetic phase barriers.
        let mut add_threads = |mut ids: Vec<&str>, phase, first_row| {
            ids.sort_by_key(|id| layers.get(id).copied());
            let mut row = first_row;
            for group in ids.chunk_by(|a, b| layers.get(a) == layers.get(b)) {
                for chunk in group.chunks(COLUMNS) {
                    columns = columns.max(chunk.len());
                    for (col, &id) in chunk.iter().enumerate() {
                        nodes.push(Node {
                            id: id.into(),
                            label: titles[id].clone(),
                            status: NodeStatus::Pending,
                            critical: critical.contains(id),
                            phase,
                            bounds: card(col),
                            human_only: false,
                            row,
                        });
                    }
                    row += 1;
                }
            }
            row
        };
        if phases.is_empty() {
            leading_rows = add_threads(
                plan.threads.iter().map(|t| t.id.as_str()).collect(),
                None,
                leading_rows,
            );
        }
        for (i, phase) in phases.into_iter().enumerate() {
            let rows = add_threads(
                phase.thread_ids.iter().map(String::as_str).collect(),
                Some(i),
                0,
            );
            lanes.push(Lane {
                id: phase.phase_id.clone(),
                label: phase.label.clone(),
                bounds: Rect::default(),
                status: PhaseRuntimeStatus::Pending,
                counter: format!("0/{} APPROVED", phase.thread_ids.len()),
                halted_by: None,
                blocked: false,
                collapsed: false,
                rows,
                count: phase.thread_ids.len(),
            });
        }
        let indices: BTreeMap<_, _> = nodes
            .iter()
            .enumerate()
            .skip(compiled.external_gates.len())
            .map(|(i, n)| (n.id.as_str(), i))
            .collect();
        let width = columns as f32 * (CARD + GAP) + 2. * GAP;
        let mut edges = Vec::new();
        for (from, gate) in compiled.external_gates.iter().enumerate() {
            for to in &gate.required_by_threads {
                edges.push(Edge {
                    from,
                    to: indices[to.as_str()],
                    critical: false,
                    track: 0.,
                    inlet: 0.,
                });
            }
        }
        let dependencies = plan
            .edges
            .iter()
            .map(|e| (e.from.as_str(), e.to.as_str()))
            .chain(
                plan.threads
                    .iter()
                    .flat_map(|t| t.depends_on.iter().map(|dep| (dep.as_str(), t.id.as_str()))),
            );
        for (from, to) in dependencies.collect::<BTreeSet<_>>() {
            edges.push(Edge {
                from: indices[from],
                to: indices[to],
                critical: chain.contains(&(from, to)),
                track: 0.,
                inlet: 0.,
            });
        }
        // Keep long dependency runs outside the headers and all intervening rows.
        for (i, edge) in edges.iter_mut().enumerate() {
            let inset = 4. + (i % 7) as f32 * 4.;
            edge.track = if matches!(nodes[edge.from].status, NodeStatus::Gate(_)) {
                inset
            } else {
                width - inset
            };
        }
        let mut layout = Self {
            lanes,
            nodes,
            edges,
            size: [width, 0.],
            leading_rows,
        };
        layout.reflow();
        layout
    }

    fn reflow(&mut self) {
        let mut y = self.leading_rows as f32 * (HEIGHT + GAP);
        for lane in &mut self.lanes {
            let rows = if lane.collapsed { 0 } else { lane.rows };
            let height = HEADER + rows as f32 * (HEIGHT + GAP);
            lane.bounds = Rect {
                x: GAP,
                y,
                width: self.size[0] - 2. * GAP,
                height,
            };
            y += height + GAP;
        }
        for node in &mut self.nodes {
            let top = node
                .phase
                .map_or(0., |i| self.lanes[i].bounds.y + HEADER + GAP);
            node.bounds.y = top + node.row as f32 * (HEIGHT + GAP);
        }
        // A folded phase has one set of arrowheads shared by all its threads.
        let destination = |edge: &Edge| match self.nodes[edge.to].phase {
            Some(i) if self.lanes[i].collapsed => self.nodes.len() + i,
            _ => edge.to,
        };
        let mut incoming = vec![(0, 0); self.nodes.len() + self.lanes.len()];
        for edge in &self.edges {
            incoming[destination(edge)].0 += 1;
        }
        for edge in &mut self.edges {
            let (total, next) = &mut incoming[destination(edge)];
            *next += 1;
            edge.inlet = *next as f32 / (*total + 1) as f32;
        }
        self.size[1] = (y - GAP).max(0.);
    }

    pub fn visible(&self, node: &Node) -> bool {
        node.phase.is_none_or(|i| !self.lanes[i].collapsed)
    }

    pub fn toggle(&mut self, phase_id: &str) -> bool {
        let Some(lane) = self
            .lanes
            .iter_mut()
            .find(|l| l.id == phase_id && l.status == PhaseRuntimeStatus::Approved)
        else {
            return false;
        };
        lane.collapsed = !lane.collapsed;
        self.reflow();
        true
    }

    /// Redirect cross-phase arrows to folded headers; suppress internal folded edges.
    pub fn route(&self, edge: &Edge) -> Option<[[f32; 2]; 6]> {
        let port = |node: &Node| match node.phase {
            Some(i) if self.lanes[i].collapsed => self.lanes[i].header(),
            _ => node.bounds,
        };
        let a = port(&self.nodes[edge.from]);
        let b = port(&self.nodes[edge.to]);
        if a == b {
            return None;
        }
        let (x, y) = (a.x + a.width / 2., a.y + a.height);
        let (tx, ty) = (b.x + b.width * edge.inlet, b.y);
        let track = if ty - y == GAP {
            (x + tx) / 2.
        } else {
            edge.track
        };
        Some([
            [x, y],
            [x, y + 12.],
            [track, y + 12.],
            [track, ty - 12.],
            [tx, ty - 12.],
            [tx, ty],
        ])
    }

    pub fn update(&mut self, run: Option<&ExecutionRun>) {
        let mut blocked = false;
        let mut reflow = false;
        for lane in &mut self.lanes {
            let state = run.and_then(|r| r.phase_states.iter().find(|s| s.phase_id == lane.id));
            lane.status = state.map_or(PhaseRuntimeStatus::Pending, |s| s.status);
            lane.counter = state.map_or_else(
                || format!("0/{} APPROVED", lane.count),
                |s| format!("{}/{} APPROVED", s.approved_threads, s.total_threads),
            );
            lane.halted_by = state.and_then(|s| s.halted_by_thread.clone());
            lane.blocked = blocked;
            blocked |= matches!(
                lane.status,
                PhaseRuntimeStatus::Halted | PhaseRuntimeStatus::HaltedUnconfirmedStop
            );
            if lane.collapsed && lane.status != PhaseRuntimeStatus::Approved {
                lane.collapsed = false;
                reflow = true;
            }
        }
        if reflow {
            self.reflow();
        }
        let states: BTreeMap<_, _> = run
            .into_iter()
            .flat_map(|r| &r.nodes)
            .map(|(id, n)| (id.as_str(), &n.node))
            .collect();
        for node in &mut self.nodes {
            if matches!(node.status, NodeStatus::Gate(_)) {
                node.status = NodeStatus::Gate(run.map_or(ExternalGateStatus::Pending, |run| {
                    super::run_drawer::gate_status(run, &node.id, node.human_only)
                }));
                continue;
            }
            let lane = node.phase.map(|i| &self.lanes[i]);
            let state = states.get(node.id.as_str());
            let status = state.map_or(ExecutionNodeStatus::Pending, |n| n.status);
            node.status = match status {
                // The scheduler persists interrupted siblings as failed, not cancelled.
                ExecutionNodeStatus::Failed
                    if state
                        .and_then(|n| n.blocking_reason.as_deref())
                        .is_some_and(|reason| reason.starts_with("Interrupted by ")) =>
                {
                    NodeStatus::Interrupted
                }
                ExecutionNodeStatus::Failed => NodeStatus::Failed,
                _ if lane.is_some_and(|l| {
                    matches!(
                        l.status,
                        PhaseRuntimeStatus::Halted | PhaseRuntimeStatus::HaltedUnconfirmedStop
                    ) && l.halted_by.as_ref() == Some(&node.id)
                }) =>
                {
                    NodeStatus::Failed
                }
                ExecutionNodeStatus::Cancelled => NodeStatus::Interrupted,
                _ if lane.is_some_and(|l| l.blocked) => NodeStatus::BarrierBlocked,
                ExecutionNodeStatus::Passed => NodeStatus::Approved,
                _ if state.is_none()
                    && lane.is_some_and(|l| l.status == PhaseRuntimeStatus::Approved) =>
                {
                    NodeStatus::Approved
                }
                ExecutionNodeStatus::Pending => NodeStatus::Pending,
                ExecutionNodeStatus::Blocked => NodeStatus::Blocked,
                _ => NodeStatus::Running,
            };
        }
        for edge in &self.edges {
            if matches!(
                self.nodes[edge.from].status,
                NodeStatus::Gate(ExternalGateStatus::Pending | ExternalGateStatus::Revoked)
            ) && matches!(
                self.nodes[edge.to].status,
                NodeStatus::Pending | NodeStatus::Blocked
            ) {
                self.nodes[edge.to].status = NodeStatus::GateBlocked;
            }
        }
    }
}

fn card(column: usize) -> Rect {
    Rect {
        x: GAP * 1.5 + column as f32 * (CARD + GAP),
        y: 0.,
        width: CARD,
        height: HEIGHT,
    }
}
