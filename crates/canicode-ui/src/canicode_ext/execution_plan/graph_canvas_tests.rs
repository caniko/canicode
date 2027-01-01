use super::super::graph_layout::{Node, Rect};
use super::*;
use canicode_protocol::execution_plans::{BudgetConfig, ReviewPolicy};
use canicode_protocol::execution_runs::ExternalGateStatus;
use serde_json::json;

fn plan() -> CompiledRunPlan {
    let role = json!({"role":"worker", "source":"plan", "selection":{"instanceId":"codex", "model":"small"}, "effort":"high", "freshContext":true});
    let threads: Vec<_> = (1..=28).map(|i| json!({
        "id":format!("T{i}"), "title":format!("Thread {i}"), "displayLabel":format!("{i}"),
        "kind":"micro", "section":"B", "dependsOn":[], "ownedFiles":[], "readOnlyRefs":[],
        "estPeakContext":500, "runWhy":"", "reviewWhy":"", "prompt":"", "run":role, "review":role
    })).collect();
    let ids =
        |range: std::ops::RangeInclusive<usize>| range.map(|i| format!("T{i}")).collect::<Vec<_>>();
    let phases: Vec<_> = [1..=13,14..=16,17..=19,20..=22,23..=25,26..=28].into_iter().enumerate().rev()
        .map(|(i, range)| json!({"phaseId":format!("p{i}"), "ordinal":i, "label":format!("Phase {i}"), "threadIds":ids(range)})).collect();
    serde_json::from_value(json!({
        "version":1, "environmentId":"env", "projectId":"project", "title":"Release",
        "budget":BudgetConfig::DEFAULT, "reviewPolicy":ReviewPolicy::v1(), "handoffMaxWords":250,
        "threads":threads, "declaredPhases":phases, "rolesRevision":1, "policySnapshot":null,
        "edges":[{"from":"T1","to":"T2"},{"from":"T2","to":"T14"},{"from":"T1","to":"T14"}],
        "dagLayers":[["T1","T3","T4","T5","T6","T7","T8","T9","T10","T11","T12","T13","T15","T16"], ["T2"], ["T14"], ids(17..=28)],
        "criticalPath":["T1","T2","T14"], "maxParallelism":14, "initialFrontier":["T1"],
        "externalGates":[{"gateId":"legal","label":"Legal clearance","kind":"human_legal","requiredByThreads":["T14","T28"]}]
    })).unwrap()
}

fn run() -> ExecutionRun {
    let mut nodes = json!({});
    for (id, status) in [("T14", "blocked"), ("T15", "running"), ("T16", "cancelled")] {
        nodes[id] = json!({
            "planThreadId":id, "status":status, "attempt":1, "fixCyclesUsed":0,
            "runtimeThreadId":null, "reviewerThreadId":null, "worktreePath":null,
            "baseRefSha":null, "headCommitSha":null, "peakTokensObserved":0, "handoffs":[],
            "diffViolations":[], "blockingReason":null, "startedAt":null, "completedAt":null
        });
    }
    serde_json::from_value(json!({
        "id":"run", "environmentId":"env", "projectId":"project", "preparedPlanId":"plan",
        "baseBranchRef":"main", "maxConcurrency":4, "status":"running", "revision":1,
        "createdAt":"2026-01-01T00:00:00Z", "updatedAt":"2026-01-01T00:00:00Z", "completedAt":null,
        "nodes":nodes, "phaseStates":[
            {"phaseId":"p0","ordinal":0,"status":"approved","approvedThreads":13,"totalThreads":13,"unconfirmedStopThreads":[]},
            {"phaseId":"p1","ordinal":1,"status":"active","approvedThreads":0,"totalThreads":3,"unconfirmedStopThreads":[]}
        ]
    })).unwrap()
}

fn node<'a>(layout: &'a GraphLayout, id: &str) -> &'a Node {
    layout.nodes.iter().find(|n| n.id == id).unwrap()
}

fn center(rect: Rect) -> [f32; 2] {
    [rect.x + rect.width / 2., rect.y + rect.height / 2.]
}

#[test]
fn six_declared_lanes_pack_28_threads_without_overlaps_or_crossing_cards() {
    let plan = plan();
    let layout = GraphLayout::new(&plan);
    assert_eq!(layout.lanes.len(), 6);
    assert_eq!(layout.nodes.len(), 29);
    for (i, phase) in plan.declared_phases.iter().rev().enumerate() {
        let lane = &layout.lanes[i];
        assert_eq!(lane.id, phase.phase_id);
        if i > 0 {
            let above = layout.lanes[i - 1].bounds;
            assert!(above.y + above.height < lane.bounds.y);
        }
        for id in &phase.thread_ids {
            let n = node(&layout, id);
            assert_eq!(n.phase, Some(i));
            let b = n.bounds;
            assert!(
                b.y >= lane.bounds.y + lane.header().height
                    && b.y + b.height <= lane.bounds.y + lane.bounds.height
            );
            assert!(b.x >= lane.bounds.x && b.x + b.width <= lane.bounds.x + lane.bounds.width);
        }
    }
    assert!(node(&layout, "T2").bounds.y > node(&layout, "T13").bounds.y);
    assert!(node(&layout, "T14").bounds.y > node(&layout, "T16").bounds.y);
    for (i, n) in layout.nodes.iter().enumerate() {
        for other in &layout.nodes[..i] {
            let a = n.bounds;
            let b = other.bounds;
            assert!(
                a.x + a.width <= b.x
                    || b.x + b.width <= a.x
                    || a.y + a.height <= b.y
                    || b.y + b.height <= a.y
            );
        }
        for edge in &layout.edges {
            for segment in layout.route(edge).unwrap().windows(2) {
                let [x, y] = segment[0];
                let [u, v] = segment[1];
                let b = n.bounds;
                assert!(
                    x.max(u) <= b.x
                        || x.min(u) >= b.x + b.width
                        || y.max(v) <= b.y
                        || y.min(v) >= b.y + b.height
                );
            }
        }
    }
}

#[test]
fn only_consecutive_critical_edges_are_tagged_and_gates_fan_out() {
    let layout = GraphLayout::new(&plan());
    let links = |critical| {
        layout
            .edges
            .iter()
            .filter(|e| e.critical == critical)
            .map(|e| {
                (
                    layout.nodes[e.from].id.as_str(),
                    layout.nodes[e.to].id.as_str(),
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(links(true), [("T1", "T2"), ("T2", "T14")]);
    assert_eq!(
        links(false),
        [("legal", "T14"), ("legal", "T28"), ("T1", "T14")]
    );
    let mut inlets: Vec<_> = layout
        .edges
        .iter()
        .filter(|e| layout.nodes[e.to].id == "T14")
        .map(|e| layout.route(e).unwrap()[5][0])
        .collect();
    inlets.sort_by(f32::total_cmp);
    assert!(inlets.windows(2).all(|pair| pair[1] - pair[0] > 10.));
}

#[test]
fn folded_phase_separates_gate_and_critical_inlets_across_threads() {
    let mut plan = plan();
    plan.external_gates[0].required_by_threads = vec!["T16".into()];
    plan.plan
        .edges
        .retain(|e| e.from.as_str() != "T1" || e.to.as_str() != "T14");
    let mut run = run();
    run.phase_states[1].status = PhaseRuntimeStatus::Approved;
    let mut layout = ExecutionGraphCanvas::new(&plan, Some(&run)).layout;
    assert!(layout.toggle("p1"));
    let tips: Vec<_> = layout
        .edges
        .iter()
        .filter(|e| layout.nodes[e.to].phase == Some(1))
        .map(|e| layout.route(e).unwrap()[5])
        .collect();
    assert_eq!(tips.len(), 2);
    assert!(
        tips.iter()
            .all(|tip| layout.lanes[1].header().contains(*tip))
    );
    assert!((tips[0][0] - tips[1][0]).abs() > 10.);
}

#[test]
fn approved_header_compacts_redirects_and_reopens_on_state_change() {
    let mut run = run();
    let mut canvas = ExecutionGraphCanvas::new(&plan(), Some(&run));
    let before = canvas.layout.size;
    let first = &canvas.layout.lanes[0];
    assert_eq!(first.counter, "13/13 APPROVED");
    let saved = first.bounds.height - first.header().height;
    let next = canvas.layout.lanes[1].bounds.y;
    let click = canvas.viewport.project(center(first.header()));
    canvas.pointer_down(click);
    assert_eq!(
        canvas.pointer_up(click),
        Some(GraphCanvasEvent::TogglePhaseCollapse("p0".into()))
    );
    assert_eq!(canvas.layout.size[1], before[1] - saved);
    assert_eq!(canvas.layout.lanes[1].bounds.y, next - saved);
    assert!(!canvas.layout.visible(node(&canvas.layout, "T1")));
    assert!(!canvas.layout.toggle("p1"));
    for e in canvas.layout.edges.iter().filter(|e| e.critical) {
        let route = canvas.layout.route(e);
        if canvas.layout.nodes[e.to].id == "T2" {
            assert!(route.is_none());
        } else {
            assert_eq!(
                route.unwrap()[0][1],
                canvas.layout.lanes[0].bounds.y + canvas.layout.lanes[0].header().height
            );
        }
    }
    canvas.update_run(Some(&run));
    assert!(canvas.layout.lanes[0].collapsed);
    assert!(canvas.layout.toggle("p0"));
    assert_eq!(canvas.layout.size, before);
    assert!(canvas.layout.toggle("p0"));
    run.phase_states[0].status = PhaseRuntimeStatus::Active;
    canvas.update_run(Some(&run));
    assert!(!canvas.layout.lanes[0].collapsed);
    assert_eq!(canvas.layout.size, before);
}

#[test]
fn halt_marks_cause_and_all_later_phases_until_recovery() {
    let mut run = run();
    let mut canvas = ExecutionGraphCanvas::new(&plan(), Some(&run));
    assert_eq!(node(&canvas.layout, "T1").status, NodeStatus::Approved);
    assert_eq!(node(&canvas.layout, "T15").status, NodeStatus::Running);
    assert_eq!(node(&canvas.layout, "T16").status, NodeStatus::Interrupted);
    let sibling = &mut run
        .nodes
        .get_mut(&canicode_protocol::primitives::PlanThreadId::new("T16").unwrap())
        .unwrap()
        .node;
    sibling.status = canicode_protocol::p5::ExecutionNodeStatus::Failed;
    sibling.blocking_reason = Some("Interrupted by phase halt; explicit retry required.".into());
    for status in [
        PhaseRuntimeStatus::Halted,
        PhaseRuntimeStatus::HaltedUnconfirmedStop,
    ] {
        run.phase_states[1].status = status;
        run.phase_states[1].halted_by_thread = Some("T15".into());
        canvas.update_run(Some(&run));
        assert_eq!(node(&canvas.layout, "T15").status, NodeStatus::Failed);
        assert_eq!(node(&canvas.layout, "T16").status, NodeStatus::Interrupted);
        assert_eq!(canvas.layout.lanes[1].status, status);
        assert!(!canvas.layout.lanes[1].blocked);
        assert!(canvas.layout.lanes[2..].iter().all(|l| l.blocked));
        for i in 17..=28 {
            assert_eq!(
                node(&canvas.layout, &format!("T{i}")).status,
                NodeStatus::BarrierBlocked
            );
        }
    }
    run.phase_states[1].status = PhaseRuntimeStatus::Active;
    run.phase_states[1].halted_by_thread = None;
    canvas.update_run(Some(&run));
    assert!(canvas.layout.lanes.iter().all(|l| !l.blocked));
    assert_eq!(node(&canvas.layout, "T28").status, NodeStatus::GateBlocked);
}

#[test]
fn gate_resolution_revocation_and_transformed_selection() {
    let mut run = run();
    let mut canvas = ExecutionGraphCanvas::new(&plan(), Some(&run));
    assert_eq!(node(&canvas.layout, "T14").status, NodeStatus::GateBlocked);
    run.external_gates.push(serde_json::from_value(json!({"gateId":"legal","status":"satisfied","resolvedBy":"operator","actorKind":"human","resolvedAt":"now"})).unwrap());
    canvas.update_run(Some(&run));
    assert_eq!(node(&canvas.layout, "T28").status, NodeStatus::Pending);
    run.external_gates[0].status = ExternalGateStatus::Revoked;
    run.approval_receipts.push(serde_json::from_value(json!({
        "receiptId":"review", "planRevision":"1", "threadId":"T14", "workerAttempt":1,
        "reviewCycle":1, "repoCandidateShas":{}, "diffDigest":"digest", "verificationRecords":[],
        "reviewerIdentity":"reviewer", "reviewerModel":"small", "reasoningEffort":"high",
        "verdict":"APPROVED", "issuedAt":"now", "valid":true
    })).unwrap());
    canvas.update_run(Some(&run));
    assert_eq!(node(&canvas.layout, "T14").status, NodeStatus::GateBlocked);
    assert_eq!(canvas.layout.lanes[1].counter, "0/3 APPROVED");
    assert_eq!(node(&canvas.layout, "T28").status, NodeStatus::GateBlocked);
    canvas.viewport.zoom_at(0.5, [60., 80.]);
    canvas.viewport.pan([70., -20.]);
    for (id, action) in [
        (
            "legal",
            GraphCanvasEvent::SelectExternalGate("legal".into()),
        ),
        ("T14", GraphCanvasEvent::SelectThread("T14".into())),
    ] {
        let p = canvas
            .viewport
            .project(center(node(&canvas.layout, id).bounds));
        canvas.pointer_down(p);
        assert_eq!(canvas.pointer_up(p), Some(action));
        canvas.pointer_down(p);
        assert!(canvas.pointer_move([p[0] + 10., p[1]]));
        assert!(canvas.pointer_up(p).is_none());
    }
}

#[test]
fn viewport_clamps_around_pointer_and_centers_whole_graph() {
    let mut v = Viewport::default();
    v.pan([50., -40.]);
    assert_eq!(v.project([0., 0.]), [66., -24.]);
    let anchor = [104., 212.];
    let world = v.world(anchor);
    for (factor, expected) in [(100., Viewport::MAX), (0.0001, Viewport::MIN)] {
        v.zoom_at(factor, anchor);
        assert_eq!(v.zoom, expected);
        assert_eq!(v.project(world), anchor);
    }
    let size = GraphLayout::new(&plan()).size;
    for [w, h] in [[360., 800.], [1440., 600.]] {
        v.fit([w, h], size);
        let [x, y] = v.project(size);
        assert!(x <= w - 15.99 && y <= h - 15.99);
        assert!((x + v.offset[0] - w).abs() < 0.001 && (y + v.offset[1] - h).abs() < 0.001);
    }
    let previous = v;
    v.fit([0., 0.], size);
    assert_eq!(v, previous);
    v.fit([500., 500.], [1., 1.]);
    assert_eq!(v.zoom, Viewport::MAX);
    v.fit([1., 1.], size);
    assert_eq!(v.zoom, Viewport::MIN);
}
