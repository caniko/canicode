//! Deterministic wave-swimlane DAG layout engine ported from `apps/web/src/components/executionPlan/layout.ts`.

use std::collections::HashMap;

use canicode_plan::{PlanGraph, PlanThreadId};
use serde::{Deserialize, Serialize};

pub const CARD_WIDTH: f64 = 240.0;
pub const CARD_HEIGHT: f64 = 112.0;
const GAP: f64 = 96.0;
const PADDING: f64 = 24.0;
const CARD_GAP: f64 = 20.0;
const TRACK: f64 = 6.0;
const HEADING_WIDTH: f64 = 96.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Orientation {
    #[default]
    #[serde(rename = "LR")]
    Lr,
    #[serde(rename = "TB")]
    Tb,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphBounds {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutLane {
    /// Zero-based ASAP wave, or `None` for unscheduled/blocked threads.
    pub wave: Option<usize>,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutCard {
    pub id: PlanThreadId,
    pub wave: Option<usize>,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutLink {
    pub from: PlanThreadId,
    pub to: PlanThreadId,
    pub path: String,
    /// True when the route passes through at least one intervening wave (including into blocked lane).
    pub crosses_waves: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphViewModel {
    pub bounds: GraphBounds,
    pub lanes: Vec<LayoutLane>,
    pub cards: Vec<LayoutCard>,
    pub links: Vec<LayoutLink>,
}

#[derive(Clone, Debug)]
struct Vertex {
    id: Option<PlanThreadId>,
    layer: usize,
    rank: usize,
    before: Vec<usize>,
    after: Vec<usize>,
    order: usize,
    weight: f64,
    center: f64,
}

fn fmt_num(v: f64) -> String {
    let clean = if v == -0.0 { 0.0 } else { v };
    if (clean - clean.round()).abs() < 1e-9 {
        format!("{}", clean.round() as i64)
    } else {
        let s = format!("{clean:.2}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn fmt_point(lr: bool, flow: f64, across: f64) -> String {
    if lr {
        format!("{} {}", fmt_num(flow), fmt_num(across))
    } else {
        format!("{} {}", fmt_num(across), fmt_num(flow))
    }
}

fn sweep(layers: &mut [Vec<usize>], arena: &mut [Vertex], forward: bool) {
    if layers.len() < 2 {
        return;
    }
    let indices: Vec<usize> = if forward {
        (1..layers.len()).collect()
    } else {
        (0..layers.len() - 1).rev().collect()
    };
    for i in indices {
        for &vid in &layers[i] {
            let neighbors = if forward {
                &arena[vid].before
            } else {
                &arena[vid].after
            };
            let weight = if neighbors.is_empty() {
                arena[vid].order as f64
            } else {
                let sum: usize = neighbors.iter().map(|&n| arena[n].order).sum();
                sum as f64 / neighbors.len() as f64
            };
            arena[vid].weight = weight;
        }
        layers[i].sort_by(|&a, &b| {
            arena[a]
                .weight
                .total_cmp(&arena[b].weight)
                .then_with(|| arena[a].rank.cmp(&arena[b].rank))
        });
        for (order, &vid) in layers[i].iter().enumerate() {
            arena[vid].order = order;
        }
    }
}

fn port(arena: &[Vertex], vid: usize, peers: &[usize], other: usize, span: f64) -> f64 {
    if peers.len() <= 1 {
        return arena[vid].center;
    }
    let pos = peers.iter().position(|&p| p == other).unwrap_or(0);
    let fraction = (pos + 1) as f64 / (peers.len() + 1) as f64;
    arena[vid].center + ((fraction - 0.5) * span * 100.0).round() / 100.0
}

/// Computes deterministic wave swimlanes, thread cards, and Bezier edge routes for a parsed `PlanGraph`.
pub fn layout_plan(graph: &PlanGraph, orientation: Orientation) -> GraphViewModel {
    let waves = &graph.analysis.waves;
    let edges = &graph.analysis.edges;

    let mut scheduled: HashMap<&str, usize> = HashMap::new();
    for (wave_idx, wave) in waves.iter().enumerate() {
        for id in wave {
            scheduled.insert(id.as_str(), wave_idx);
        }
    }

    let mut layers: Vec<Vec<usize>> = (0..waves.len()).map(|_| Vec::new()).collect();
    let mut arena: Vec<Vertex> = Vec::new();
    let mut vertices: HashMap<PlanThreadId, usize> = HashMap::new();

    let mut ids: Vec<&str> = graph
        .document
        .threads
        .iter()
        .map(|t| t.id.as_str())
        .collect();
    ids.sort_unstable();
    ids.dedup();

    for id in ids {
        let layer_idx = scheduled.get(id).copied().unwrap_or(waves.len());
        if layer_idx >= layers.len() {
            layers.resize_with(layer_idx + 1, Vec::new);
        }
        let order = layers[layer_idx].len();
        let vid = arena.len();
        arena.push(Vertex {
            id: Some(id.to_string()),
            layer: layer_idx,
            rank: vertices.len(),
            before: Vec::new(),
            after: Vec::new(),
            order,
            weight: 0.0,
            center: 0.0,
        });
        layers[layer_idx].push(vid);
        vertices.insert(id.to_string(), vid);
    }

    let mut sorted_edges: Vec<(&str, &str)> = edges
        .iter()
        .map(|e| (e.from.as_str(), e.to.as_str()))
        .collect();
    sorted_edges.sort_unstable();

    let mut routes: Vec<(PlanThreadId, PlanThreadId, Vec<usize>)> = Vec::new();
    let mut rank = vertices.len();
    for (from, to) in sorted_edges {
        let (Some(&start), Some(&end)) = (vertices.get(from), vertices.get(to)) else {
            continue;
        };
        let mut stops = vec![start];
        let mut prev = start;
        let start_layer = arena[start].layer;
        let end_layer = arena[end].layer;
        if end_layer > start_layer {
            for layer_idx in (start_layer + 1)..=end_layer {
                let next = if layer_idx == end_layer {
                    end
                } else {
                    let order = layers[layer_idx].len();
                    let dummy_id = arena.len();
                    arena.push(Vertex {
                        id: None,
                        layer: layer_idx,
                        rank,
                        before: Vec::new(),
                        after: Vec::new(),
                        order,
                        weight: 0.0,
                        center: 0.0,
                    });
                    rank += 1;
                    layers[layer_idx].push(dummy_id);
                    dummy_id
                };
                arena[prev].after.push(next);
                arena[next].before.push(prev);
                stops.push(next);
                prev = next;
            }
        } else if start_layer == end_layer {
            stops.push(end);
        }
        routes.push((from.to_string(), to.to_string(), stops));
    }

    for _ in 0..2 {
        sweep(&mut layers, &mut arena, true);
        sweep(&mut layers, &mut arena, false);
    }

    let lr = orientation == Orientation::Lr;
    let depth = if lr { CARD_WIDTH } else { CARD_HEIGHT };
    let span = if lr { CARD_HEIGHT } else { CARD_WIDTH };
    let pitch = depth + GAP;

    let mut breadth: f64 = 0.0;
    for layer in &layers {
        let mut cursor = if lr { PADDING } else { HEADING_WIDTH };
        for &vid in layer {
            let slot = if arena[vid].id.is_none() {
                TRACK
            } else {
                span + CARD_GAP
            };
            arena[vid].center = cursor + slot / 2.0;
            cursor += slot;
        }
        breadth = breadth.max(cursor + PADDING);
    }

    // Sort fan-in/fan-out peers by final order for crossing-free port spacing.
    let orders: Vec<usize> = arena.iter().map(|v| v.order).collect();
    for v in &mut arena {
        if v.before.len() > 1 {
            v.before.sort_by_key(|&peer| orders[peer]);
        }
        if v.after.len() > 1 {
            v.after.sort_by_key(|&peer| orders[peer]);
        }
    }

    let mut lanes = Vec::with_capacity(layers.len());
    let mut cards = Vec::with_capacity(vertices.len());
    for (index, layer) in layers.iter().enumerate() {
        let wave = if index == waves.len() {
            None
        } else {
            Some(index)
        };
        let flow = (index as f64) * pitch;
        let size = depth + 2.0 * PADDING;
        lanes.push(if lr {
            LayoutLane {
                wave,
                x: flow,
                y: 0.0,
                width: size,
                height: breadth,
            }
        } else {
            LayoutLane {
                wave,
                x: 0.0,
                y: flow,
                width: breadth,
                height: size,
            }
        });
        for &vid in layer {
            let Some(ref id) = arena[vid].id else {
                continue;
            };
            let across = arena[vid].center - span / 2.0;
            cards.push(LayoutCard {
                id: id.clone(),
                wave,
                x: if lr { flow + PADDING } else { across },
                y: if lr { across } else { flow + PADDING },
                width: CARD_WIDTH,
                height: CARD_HEIGHT,
            });
        }
    }

    let mut links = Vec::with_capacity(routes.len());
    let mut blocked_tracks: usize = 0;
    for (from, to, stops) in routes {
        if stops.len() < 2 {
            continue;
        }
        let start = stops[0];
        let end = stops[stops.len() - 1];
        let mut flow = (arena[start].layer as f64) * pitch + PADDING + depth;
        let path = if arena[start].layer == arena[end].layer {
            blocked_tracks += 1;
            let bend = flow + PADDING + (blocked_tracks as f64) * TRACK;
            format!(
                "M{} C{} {} {}",
                fmt_point(lr, flow, arena[start].center - 12.0),
                fmt_point(lr, bend, arena[start].center - 24.0),
                fmt_point(lr, bend, arena[end].center + 24.0),
                fmt_point(lr, flow, arena[end].center + 12.0),
            )
        } else {
            let mut across = port(&arena, start, &arena[start].after, stops[1], span);
            let mut d = format!("M{}", fmt_point(lr, flow, across));
            for i in 1..stops.len() {
                let b = stops[i];
                let target = if arena[b].id.is_none() {
                    arena[b].center
                } else {
                    port(&arena, b, &arena[b].before, stops[i - 1], span)
                };
                let bend = flow + GAP / 2.0;
                flow += GAP;
                d.push_str(&format!(
                    " C{} {} {}",
                    fmt_point(lr, bend, across),
                    fmt_point(lr, bend, target),
                    fmt_point(lr, flow, target),
                ));
                across = target;
                if arena[b].id.is_none() {
                    flow += depth;
                    d.push_str(&format!(" L{}", fmt_point(lr, flow, arena[b].center)));
                }
            }
            d
        };
        links.push(LayoutLink {
            from,
            to,
            path,
            crosses_waves: stops.len() > 2,
        });
    }

    let length = (layers.len() as f64) * pitch + (blocked_tracks as f64) * TRACK;
    let bounds = if lr {
        GraphBounds {
            width: length,
            height: breadth,
        }
    } else {
        GraphBounds {
            width: breadth,
            height: length,
        }
    };

    GraphViewModel {
        bounds,
        lanes,
        cards,
        links,
    }
}
