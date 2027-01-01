import type {
  GraphAnalysis as ContractAnalysis,
  ParseDiagnostic,
  PlanDocument,
  PlanThreadId,
  ThreadNode,
} from "@t3tools/contracts";
import { dependencyField } from "./grammar.ts";

type DependencyEdge = ContractAnalysis["edges"][number];
type Reachability = ReadonlyMap<PlanThreadId, ReadonlySet<PlanThreadId>>;

// Only the ContractAnalysis fields travel with a compiled plan.
interface GraphAnalysis extends ContractAnalysis {
  readonly diagnostics: readonly ParseDiagnostic[];
  readonly blocked: readonly PlanThreadId[];
  readonly cycleMembers: readonly PlanThreadId[];
  readonly cycles: readonly (readonly PlanThreadId[])[];
  readonly ancestors: Reachability;
  readonly descendants: Reachability;
  readonly fanIn: ReadonlyMap<PlanThreadId, number>;
  readonly fanOut: ReadonlyMap<PlanThreadId, number>;
  readonly maxMicroParallelism: number;
}

interface Vertex {
  id: PlanThreadId;
  kind: ThreadNode["kind"];
  source: PlanDocument["sourceMap"]["threads"][number];
  inputs: Set<PlanThreadId>;
  children: Vertex[];
  remaining: number;
  ancestors: Set<PlanThreadId>;
  descendants: Set<PlanThreadId>;
  length: number;
  successor?: Vertex;
}

function group(id: PlanThreadId) {
  return id.startsWith("T") ? 0 : id.startsWith("SI") ? 1 : 2;
}

function compareIds(a: PlanThreadId, b: PlanThreadId) {
  return group(a) - group(b) || a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

const compareVertices = (a: Vertex, b: Vertex) => compareIds(a.id, b.id);
const idOf = (node: Vertex) => node.id;

function level(nodes: readonly Vertex[]) {
  const waves: Vertex[][] = [];
  let ready = nodes.filter((node) => node.remaining === 0);
  while (ready.length > 0) {
    waves.push(ready);
    const next: Vertex[] = [];
    for (const node of ready) {
      for (const child of node.children) {
        if (--child.remaining === 0) next.push(child);
      }
    }
    ready = next.sort(compareVertices);
  }
  return waves;
}

function longestPath(waves: readonly Vertex[][]) {
  let start: Vertex | undefined;
  for (let i = waves.length - 1; i >= 0; i--) {
    for (const node of waves[i]!) {
      node.length = 1;
      for (const child of node.children) {
        // Blocked children have length zero. Keep the first canonical tie.
        if (child.length >= node.length) {
          node.length = child.length + 1;
          node.successor = child;
        }
      }
      if (!start || node.length > start.length) start = node;
    }
  }
  const path: PlanThreadId[] = [];
  for (let node = start; node; node = node.successor) path.push(node.id);
  return path;
}

function cyclicComponents(blocked: readonly Vertex[]) {
  const index = new Map<Vertex, number>();
  const stack: Vertex[] = [];
  const active = new Set<Vertex>();
  const components: Vertex[][] = [];

  function visit(node: Vertex): number {
    const position = index.size;
    index.set(node, position);
    stack.push(node);
    active.add(node);
    let low = position;
    for (const child of node.children) {
      const seen = index.get(child);
      if (seen === undefined) low = Math.min(low, visit(child));
      else if (active.has(child)) low = Math.min(low, seen);
    }
    if (low === position) {
      const component: Vertex[] = [];
      let member: Vertex;
      do {
        member = stack.pop()!;
        active.delete(member);
        component.push(member);
      } while (member !== node);
      if (component.length > 1 || node.inputs.has(node.id)) {
        components.push(component.sort(compareVertices));
      }
    }
    return low;
  }

  for (const node of blocked) {
    if (!index.has(node)) visit(node);
  }
  return components;
}

// SCC membership is not a path: follow real edges to give one closed witness per SCC.
function cyclePath(component: readonly Vertex[]) {
  const first = component[0]!;
  const unvisited = new Set(component);
  const path: PlanThreadId[] = [];
  function walk(node: Vertex): boolean {
    unvisited.delete(node);
    path.push(node.id);
    for (const child of node.children) {
      if (child === first && (node !== first || component.length === 1)) return true;
      if (unvisited.has(child) && walk(child)) return true;
    }
    path.pop();
    return false;
  }
  walk(first);
  path.push(first.id);
  return path;
}

function computeReachability(nodes: readonly Vertex[]) {
  const stack: Vertex[] = [];
  for (const node of nodes) {
    stack.push(node);
    while (stack.length > 0) {
      for (const child of stack.pop()!.children) {
        if (child === node || node.descendants.has(child.id)) continue;
        node.descendants.add(child.id);
        child.ancestors.add(node.id);
        stack.push(child);
      }
    }
  }
}

// Dilworth: match comparable pairs, including paths through vertices outside the subset.
function width(nodes: readonly Vertex[]) {
  const eligible = new Set(nodes.map(idOf));
  const matched = new Map<PlanThreadId, Vertex>();
  const seen = new Set<PlanThreadId>();
  function augment(node: Vertex): boolean {
    for (const id of node.descendants) {
      if (!eligible.has(id) || seen.has(id)) continue;
      seen.add(id);
      const previous = matched.get(id);
      if (!previous || augment(previous)) {
        matched.set(id, node);
        return true;
      }
    }
    return false;
  }
  for (const node of nodes) {
    seen.clear();
    augment(node);
  }
  return nodes.length - matched.size;
}

type Report = (
  node: Pick<Vertex, "id" | "source"> | undefined,
  code: ParseDiagnostic["code"],
  message: string,
  fix: string,
  relatedIds?: readonly PlanThreadId[],
  severity?: ParseDiagnostic["severity"],
) => void;

function validateStages(nodes: readonly Vertex[], microWidth: number, report: Report) {
  const contract = nodes.find((node) => node.id === "T0" || node.kind === "contract");
  if (contract) {
    const outside = nodes.filter((node) => node !== contract && !node.ancestors.has(contract.id));
    if (
      contract.id !== "T0" ||
      contract.kind !== "contract" ||
      contract.inputs.size > 0 ||
      nodes.some((node) => node !== contract && node.kind === "contract") ||
      outside.length > 0
    ) {
      report(
        contract,
        "stage",
        "T0 must be the sole contract root and precede every other thread.",
        "Make T0 a contract with no dependencies and connect every branch to it.",
        outside.map(idOf),
      );
    }
  }

  const gates = nodes.filter((node) => node.kind === "gate");
  const gate = gates[0];
  if (gates.length !== 1 || gate?.id !== "FINAL") {
    report(
      gate,
      "stage",
      "Expected exactly one gate named FINAL.",
      "Add a single FINAL gate.",
      gates.map(idOf),
    );
  } else if (gate.children.length > 0 || gate.ancestors.size !== nodes.length - 1) {
    report(
      gate,
      "stage",
      "FINAL must be terminal and reachable from every other thread.",
      "Make FINAL depend on all terminal branches and remove its outgoing edges.",
      nodes.filter((node) => node !== gate && !gate.ancestors.has(node.id)).map(idOf),
    );
  }

  if (microWidth <= 4) return;
  const micros = nodes.filter((node) => node.kind === "micro");
  const merges = nodes.filter((node) => node.kind === "merge");
  const five = micros.length === 5;
  const fiveFix = "Use two groups of three with one shared read-only input.";
  const coverage = new Map(micros.map((node) => [node.id, 0]));
  for (const merge of merges) {
    // Coverage counts direct micro inputs. A micro may consume an earlier subsystem's handoff.
    const inputs = [...merge.inputs].filter((id) => coverage.has(id));
    if (inputs.length < 3 || inputs.length > (five ? 3 : 4)) {
      report(
        merge,
        "stage",
        `${merge.id} has ${inputs.length} micro inputs.`,
        five ? fiveFix : "Give each merge three or four direct micro inputs.",
        inputs,
      );
    }
    for (const id of inputs) coverage.set(id, coverage.get(id)! + 1);
  }
  const irregular = micros.filter((node) => coverage.get(node.id) !== 1);
  const sharedFive =
    five && merges.length === 2 && irregular.length === 1 && coverage.get(irregular[0]!.id) === 2;
  if (irregular.length > 0 && !sharedFive) {
    report(
      gate,
      "stage",
      `Micro width ${microWidth} requires complete subsystem merge coverage.`,
      five ? fiveFix : "Assign each micro thread to exactly one merge.",
      irregular.map(idOf),
    );
  }
}

export function solveDag(document: PlanDocument): GraphAnalysis {
  const diagnostics: ParseDiagnostic[] = [];
  const report: Report = (node, code, message, fix, relatedIds = [], severity = "error") => {
    const dependency = code === "dependency" || code === "cycle";
    const source = node?.source;
    const field = dependencyField(source?.fields);
    const span = dependency ? (source?.fields[field] ?? source?.metadata) : source?.header;
    diagnostics.push({
      code,
      severity,
      message,
      fix,
      relatedIds,
      line: span?.line ?? document.sourceMap.sectionA.line,
      column: 1,
      ...(node && { threadId: node.id }),
      ...(dependency && { field }),
    });
  };
  const byId = new Map<PlanThreadId, Vertex>();
  for (const [i, thread] of document.threads.entries()) {
    const { id, kind, dependsOn } = thread;
    const source = document.sourceMap.threads[i]!;
    let node = byId.get(id);
    if (node) {
      report(
        { id, source },
        "duplicate_id",
        `Duplicate thread ${id}.`,
        "Give each thread a unique ID.",
      );
    } else {
      node = {
        id,
        kind,
        source,
        inputs: new Set(),
        children: [],
        remaining: 0,
        ancestors: new Set(),
        descendants: new Set(),
        length: 0,
      };
      byId.set(id, node);
    }
    for (const from of dependsOn) {
      if (node.inputs.has(from)) {
        report(
          { id, source },
          "dependency",
          `Repeated dependency ${from} -> ${id}.`,
          "List each dependency only once.",
          [from],
          "warning",
        );
      } else {
        node.inputs.add(from);
      }
    }
  }

  const nodes = [...byId.values()].sort(compareVertices);
  const hasContract = nodes[0]?.id === "T0";
  const edges: DependencyEdge[] = [];
  for (const node of nodes) {
    // Missing inputs and roots outside T0 must never release their dependents.
    node.remaining = node.inputs.size;
    if (hasContract && node.id !== "T0" && node.remaining === 0) node.remaining = 1;
    for (const from of [...node.inputs].sort(compareIds)) {
      edges.push({ from, to: node.id });
      const parent = byId.get(from);
      if (!parent || parent === node) {
        report(
          node,
          "dependency",
          parent ? `${node.id} depends on itself.` : `Unknown dependency ${from}.`,
          "Use the ID of another declared thread.",
          [from],
        );
      }
      parent?.children.push(node);
    }
  }
  const layers = level(nodes);
  const waves = layers.map((layer) => layer.map(idOf));
  const blocked = nodes.filter((node) => node.remaining > 0);
  const components = cyclicComponents(blocked);
  const cycles = components.map(cyclePath);
  for (const path of cycles) {
    report(
      byId.get(path[0]!),
      "cycle",
      `Dependency cycle: ${path.join(" -> ")}.`,
      "Remove a dependency in this cycle.",
      path,
    );
  }
  computeReachability(nodes);
  const scheduled = blocked.length === 0 ? nodes : nodes.filter((node) => node.remaining === 0);
  const maxParallelism = width(scheduled);
  const micros = scheduled.filter((node) => node.kind === "micro");
  const maxMicroParallelism = micros.length === scheduled.length ? maxParallelism : width(micros);
  validateStages(nodes, maxMicroParallelism, report);
  return {
    edges,
    waves,
    criticalPath: longestPath(layers),
    maxParallelism,
    initialFrontier: waves[0] ?? [],
    diagnostics,
    blocked: blocked.map(idOf),
    cycles,
    cycleMembers: components.flat().map(idOf).sort(compareIds),
    ancestors: new Map(nodes.map((node) => [node.id, node.ancestors])),
    descendants: new Map(nodes.map((node) => [node.id, node.descendants])),
    fanIn: new Map(nodes.map((node) => [node.id, node.inputs.size])),
    fanOut: new Map(nodes.map((node) => [node.id, node.children.length])),
    maxMicroParallelism,
  };
}

export function runnableFrontier(
  plan: { threads: readonly ThreadNode[]; edges: readonly DependencyEdge[] },
  state: ReadonlyMap<PlanThreadId, "pending" | "running" | "passed" | "failed" | "blocked">,
): readonly PlanThreadId[] {
  const inputsPassed = new Map<PlanThreadId, boolean>();
  for (const { from, to } of plan.edges) {
    if (inputsPassed.get(to) !== false) inputsPassed.set(to, state.get(from) === "passed");
  }
  const hasContract = plan.threads.some((thread) => thread.id === "T0");
  const ready = new Set<PlanThreadId>();
  for (const { id } of plan.threads) {
    if (state.get(id) === "pending" && (inputsPassed.get(id) ?? (!hasContract || id === "T0"))) {
      ready.add(id);
    }
  }
  return [...ready].sort(compareIds);
}
