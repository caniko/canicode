import type { ExecutionPlanGraph, PlanThreadId } from "@t3tools/contracts";

import type { GraphViewModel, LayoutCard, LayoutLane, LayoutLink, Orientation } from "./types";

const CARD_WIDTH = 240;
const CARD_HEIGHT = 112;
const GAP = 96;
const PADDING = 24;
const CARD_GAP = 20;
const TRACK = 6;
const HEADING_WIDTH = 96;

interface Vertex {
  id: PlanThreadId | null;
  layer: number;
  rank: number;
  before: Vertex[];
  after: Vertex[];
  order: number;
  weight: number;
  center: number;
}

function addVertex(layer: Vertex[], id: PlanThreadId | null, index: number, rank: number): Vertex {
  const v: Vertex = {
    id,
    layer: index,
    rank,
    before: [],
    after: [],
    order: layer.length,
    weight: 0,
    center: 0,
  };
  layer.push(v);
  return v;
}

function compareId(a: PlanThreadId, b: PlanThreadId) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sweep(layers: Vertex[][], forward: boolean) {
  const step = forward ? 1 : -1;
  for (let i = forward ? 1 : layers.length - 2; i >= 0 && i < layers.length; i += step) {
    const layer = layers[i]!;
    for (const v of layer) {
      const neighbors = forward ? v.before : v.after;
      let sum = 0;
      for (const neighbor of neighbors) sum += neighbor.order;
      v.weight = neighbors.length ? sum / neighbors.length : v.order;
    }
    layer.sort((a, b) => a.weight - b.weight || a.rank - b.rank);
    layer.forEach((v, index) => {
      v.order = index;
    });
  }
}

export function layoutPlan(graph: ExecutionPlanGraph, orientation: Orientation): GraphViewModel {
  const { waves, edges } = graph.analysis;
  const scheduled = new Map<PlanThreadId, number>();
  waves.forEach((wave, index) => {
    for (const id of wave) scheduled.set(id, index);
  });

  // Analysis omits unschedulable threads. Keep them out of the numbered waves.
  const layers: Vertex[][] = waves.map(() => []);
  const vertices = new Map<PlanThreadId, Vertex>();
  const ids = graph.document.threads.map((thread) => thread.id).sort(compareId);
  for (const id of ids) {
    if (vertices.has(id)) continue;
    const layer = scheduled.get(id) ?? waves.length;
    vertices.set(id, addVertex((layers[layer] ??= []), id, layer, vertices.size));
  }

  const routes: { from: PlanThreadId; to: PlanThreadId; stops: Vertex[] }[] = [];
  let rank = vertices.size;
  for (const { from, to } of edges.toSorted(
    (a, b) => compareId(a.from, b.from) || compareId(a.to, b.to),
  )) {
    const start = vertices.get(from);
    const end = vertices.get(to);
    if (!start || !end) continue;
    const stops = [start];
    let previous = start;
    for (let i = start.layer + 1; i <= end.layer; i++) {
      const next = i === end.layer ? end : addVertex(layers[i]!, null, i, rank++);
      previous.after.push(next);
      next.before.push(previous);
      stops.push(next);
      previous = next;
    }
    if (start.layer === end.layer) {
      stops.push(end);
    }
    routes.push({ from, to, stops });
  }

  for (let pass = 0; pass < 2; pass++) {
    sweep(layers, true);
    sweep(layers, false);
  }

  // Use flow and transverse coordinates so cards stay upright in both orientations.
  const lr = orientation === "LR";
  const depth = lr ? CARD_WIDTH : CARD_HEIGHT;
  const span = lr ? CARD_HEIGHT : CARD_WIDTH;
  const pitch = depth + GAP;
  const point = (flow: number, across: number) => (lr ? `${flow} ${across}` : `${across} ${flow}`);
  const lanes: LayoutLane[] = [];
  const cards: LayoutCard[] = [];
  const links: LayoutLink[] = [];
  let breadth = 0;
  for (const layer of layers) {
    // In TB the incoming curves and skip tracks run alongside the lane heading.
    let cursor = lr ? PADDING : HEADING_WIDTH;
    for (const v of layer) {
      const slot = v.id === null ? TRACK : span + CARD_GAP;
      v.center = cursor + slot / 2;
      cursor += slot;
    }
    breadth = Math.max(breadth, cursor + PADDING);
  }
  layers.forEach((layer, index) => {
    const wave = index === waves.length ? null : index;
    const flow = index * pitch;
    const size = depth + 2 * PADDING;
    lanes.push(
      lr
        ? { wave, x: flow, y: 0, width: size, height: breadth }
        : { wave, x: 0, y: flow, width: breadth, height: size },
    );
    for (const v of layer) {
      if (v.id === null) continue;
      if (v.before.length > 1) v.before.sort((a, b) => a.order - b.order);
      if (v.after.length > 1) v.after.sort((a, b) => a.order - b.order);
      const across = v.center - span / 2;
      cards.push({
        id: v.id,
        wave,
        x: lr ? flow + PADDING : across,
        y: lr ? across : flow + PADDING,
        width: CARD_WIDTH,
        height: CARD_HEIGHT,
      });
    }
  });

  // Common control depths preserve transverse order. Separate fan-in/out at the
  // card ports instead: varying the bend can make two ordered curves intersect.
  function port(v: Vertex, peers: Vertex[], other: Vertex) {
    if (peers.length === 1) return v.center;
    const fraction = (peers.indexOf(other) + 1) / (peers.length + 1);
    return v.center + Math.round((fraction - 0.5) * span * 100) / 100;
  }

  let blockedTracks = 0;
  for (const { from, to, stops } of routes) {
    const start = stops[0]!;
    const end = stops[stops.length - 1]!;
    let flow = start.layer * pitch + PADDING + depth;
    let path: string;
    if (start.layer === end.layer) {
      // Cycle and self edges turn around outside the blocked cards.
      const bend = flow + PADDING + ++blockedTracks * TRACK;
      path = `M${point(flow, start.center - 12)} C${point(bend, start.center - 24)} ${point(bend, end.center + 24)} ${point(flow, end.center + 12)}`;
    } else {
      let across = port(start, start.after, stops[1]!);
      path = `M${point(flow, across)}`;
      for (let i = 1; i < stops.length; i++) {
        const b = stops[i]!;
        const target = b.id === null ? b.center : port(b, b.before, stops[i - 1]!);
        const bend = flow + GAP / 2;
        flow += GAP;
        path += ` C${point(bend, across)} ${point(bend, target)} ${point(flow, target)}`;
        across = target;
        if (b.id === null) {
          flow += depth;
          path += ` L${point(flow, b.center)}`;
        }
      }
    }
    links.push({ from, to, path, crossesWaves: stops.length > 2 });
  }
  const length = layers.length * pitch + blockedTracks * TRACK;
  const bounds = lr ? { width: length, height: breadth } : { width: breadth, height: length };
  return { bounds, lanes, cards, links };
}
