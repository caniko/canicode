import type {
  CompiledExecutionPlan,
  ExecutionNodeStatus,
  ExecutionRun,
  ExecutionRunNodeState,
  ExecutionRunStatus,
  PlanThreadId,
  ThreadNode,
} from "@t3tools/contracts";
import { runnableFrontier } from "./dag.ts";

type SchedulerPlan = Pick<CompiledExecutionPlan, "edges" | "waves" | "criticalPath"> & {
  readonly threads: readonly Pick<ThreadNode, "id">[];
};
type SchedulerRun = Pick<ExecutionRun, "nodes" | "status" | "maxConcurrency">;
type Nodes = Record<PlanThreadId, ExecutionRunNodeState>;
type FrontierStatus = "pending" | "running" | "passed" | "failed" | "blocked";

function pendingNode(planThreadId: PlanThreadId, attempt: number): ExecutionRunNodeState {
  return {
    planThreadId,
    status: "pending",
    attempt,
    fixCyclesUsed: 0,
    runtimeThreadId: null,
    reviewerThreadId: null,
    worktreePath: null,
    baseRefSha: null,
    headCommitSha: null,
    peakTokensObserved: 0,
    handoffs: [],
    diffViolations: [],
    blockingReason: null,
    startedAt: null,
    completedAt: null,
  };
}

export function initExecutionRunNodes(compiled: SchedulerPlan): Nodes {
  const nodes: Nodes = {};
  for (const { id } of compiled.threads) nodes[id] = pendingNode(id, 0);
  return nodes;
}

function frontierStatus(status: ExecutionNodeStatus): FrontierStatus {
  switch (status) {
    case "pending":
    case "passed":
    case "failed":
    case "blocked":
      return status;
    case "cancelled":
      return "blocked";
    default:
      return "running";
  }
}

export function selectNextDispatchableNodes(
  compiled: SchedulerPlan,
  run: SchedulerRun,
): readonly PlanThreadId[] {
  if (run.status !== "running") return [];
  let slots = run.maxConcurrency;
  const state = new Map<PlanThreadId, FrontierStatus>();
  for (const { id } of compiled.threads) {
    const status = frontierStatus(run.nodes[id]!.status);
    if (status === "running" && --slots <= 0) return [];
    state.set(id, status);
  }

  // The DAG helper only reads thread IDs, not the role fields replaced during compilation.
  const ready = runnableFrontier(
    { threads: compiled.threads as readonly ThreadNode[], edges: compiled.edges },
    state,
  );
  if (ready.length < 2) return ready;

  // Stable partition preserves runnableFrontier's canonical order within each priority.
  const critical = new Set(compiled.criticalPath);
  const selected: PlanThreadId[] = [];
  for (const priority of [true, false]) {
    for (const id of ready) {
      if (critical.has(id) !== priority) continue;
      selected.push(id);
      if (selected.length === slots) return selected;
    }
  }
  return selected;
}

function updateDescendants(compiled: SchedulerPlan, nodes: Nodes, root: PlanThreadId) {
  const inputs = Map.groupBy(compiled.edges, (edge) => edge.to);
  const changed = new Set([root]);
  // Topological order lets a join see every updated parent, including indirect blockers.
  for (const wave of compiled.waves) {
    for (const id of wave) {
      const parents = inputs.get(id);
      if (!parents?.some(({ from }) => changed.has(from))) continue;
      const node = nodes[id]!;
      if (node.status !== "pending" && node.status !== "blocked") continue;
      const blocker = parents.find(({ from }) => {
        const status = frontierStatus(nodes[from]!.status);
        return status === "failed" || status === "blocked";
      });
      const status = blocker ? "blocked" : "pending";
      const blockingReason = blocker ? `Blocked by ${blocker.from}.` : null;
      if (node.status !== status) changed.add(id);
      if (node.status !== status || node.blockingReason !== blockingReason) {
        nodes[id] = { ...node, status, blockingReason };
      }
    }
  }
  return nodes;
}

export function applyNodeFailureCascade(
  compiled: SchedulerPlan,
  nodes: ExecutionRun["nodes"],
  failedId: PlanThreadId,
): Nodes {
  if (nodes[failedId]?.status !== "failed") return nodes;
  return updateDescendants(compiled, { ...nodes }, failedId);
}

export function resetNodeForRetry(
  compiled: SchedulerPlan,
  nodes: ExecutionRun["nodes"],
  retryId: PlanThreadId,
): { ok: true; nodes: Nodes } | { ok: false; reason: string } {
  const node = nodes[retryId];
  if (node?.status !== "failed" && node?.status !== "blocked") {
    return { ok: false, reason: `${retryId} is not failed or blocked.` };
  }
  for (const { from, to } of compiled.edges) {
    if (to === retryId && nodes[from]?.status !== "passed") {
      return { ok: false, reason: `${retryId} requires ${from} to pass first.` };
    }
  }
  const next = { ...nodes, [retryId]: pendingNode(retryId, node.attempt + 1) };
  return { ok: true, nodes: updateDescendants(compiled, next, retryId) };
}

export function deriveRunStatus(run: SchedulerRun): ExecutionRunStatus {
  if (run.status === "cancelled") return "cancelled";
  const unfinished = run.status === "paused" ? "paused" : "running";
  let allPassed = true;
  let failed = false;
  for (const node of Object.values(run.nodes)) {
    const status = frontierStatus(node.status);
    // After cascading, the earliest pending node in a DAG is runnable if nothing is active.
    if (status === "running" || status === "pending") return unfinished;
    if (status !== "passed") allPassed = false;
    if (status === "failed") failed = true;
  }
  if (allPassed) return "completed";
  return failed ? "failed" : unfinished;
}
