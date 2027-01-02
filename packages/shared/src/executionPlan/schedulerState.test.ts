import {
  PlanThreadId,
  type ExecutionNodeStatus,
  type ExecutionRunNodeState,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyNodeFailureCascade,
  deriveRunStatus,
  initExecutionRunNodes,
  resetNodeForRetry,
  selectNextDispatchableNodes,
} from "./schedulerState.ts";

const t0 = PlanThreadId.make("T0");
const t2 = PlanThreadId.make("T2");
const t3 = PlanThreadId.make("T3");
const t10 = PlanThreadId.make("T10");
const t11 = PlanThreadId.make("T11");
const t12 = PlanThreadId.make("T12");
const t13 = PlanThreadId.make("T13");
const merge = PlanThreadId.make("SI1");
const final = PlanThreadId.make("FINAL");

const compiled = {
  threads: [final, merge, t13, t12, t11, t10, t3, t2, t0].map((id) => ({ id })),
  edges: [
    { from: merge, to: final },
    { from: t3, to: merge },
    { from: t10, to: merge },
    { from: t13, to: merge },
    { from: t12, to: t13 },
    { from: t11, to: t12 },
    { from: t2, to: t3 },
    { from: t0, to: t11 },
    { from: t0, to: t10 },
    { from: t0, to: t2 },
  ],
  waves: [[t0], [t2, t10, t11], [t3, t12], [t13], [merge], [final]],
  criticalPath: [t0, t11, t12, t13, merge, final],
};

function setStatus(
  nodes: Record<PlanThreadId, ExecutionRunNodeState>,
  id: PlanThreadId,
  status: ExecutionNodeStatus,
) {
  nodes[id] = { ...nodes[id]!, status };
}

function startRun() {
  return { nodes: initExecutionRunNodes(compiled), status: "running", maxConcurrency: 3 } as const;
}

describe("execution scheduler", () => {
  it("fills slots from the critical path then canonical IDs without waiting for a wave", () => {
    const run = startRun();
    expect(selectNextDispatchableNodes(compiled, run)).toEqual([t0]);
    setStatus(run.nodes, t0, "passed");
    expect(selectNextDispatchableNodes(compiled, run)).toEqual([t11, t2, t10]);
    expect(selectNextDispatchableNodes(compiled, { ...run, maxConcurrency: 2 })).toEqual([t11, t2]);

    setStatus(run.nodes, t2, "running");
    setStatus(run.nodes, t11, "passed");
    expect(selectNextDispatchableNodes(compiled, { ...run, maxConcurrency: 2 })).toEqual([t12]);
    expect(selectNextDispatchableNodes(compiled, run)).toEqual([t12, t10]);
  });

  it("holds a slot through every active phase, even when the cap drops below occupancy", () => {
    const run = startRun();
    setStatus(run.nodes, t0, "passed");
    setStatus(run.nodes, t2, "running");
    const phases = [
      "assembling",
      "running",
      "verifying_diff",
      "reviewing",
      "fixing",
      "handoff",
    ] as const;
    for (const phase of phases) {
      setStatus(run.nodes, t10, phase);
      expect(selectNextDispatchableNodes(compiled, run)).toEqual([t11]);
      expect(selectNextDispatchableNodes(compiled, { ...run, maxConcurrency: 2 })).toEqual([]);
    }
    expect(selectNextDispatchableNodes(compiled, { ...run, maxConcurrency: 1 })).toEqual([]);
  });

  it("blocks only descendants and drains independent work before failing the run", () => {
    const run = startRun();
    setStatus(run.nodes, t0, "passed");
    setStatus(run.nodes, t11, "failed");
    setStatus(run.nodes, t10, "passed");
    setStatus(run.nodes, t2, "running");
    const nodes = applyNodeFailureCascade(compiled, run.nodes, t11);
    const draining = { ...run, nodes };
    for (const id of [t12, t13, merge, final]) expect(nodes[id]?.status).toBe("blocked");
    expect(run.nodes[t12]?.status).toBe("pending");
    expect(nodes[t2]?.status).toBe("running");
    expect(deriveRunStatus(draining)).toBe("running");
    setStatus(nodes, t2, "passed");
    expect(deriveRunStatus(draining)).toBe("running");
    expect(selectNextDispatchableNodes(compiled, draining)).toEqual([t3]);
    setStatus(nodes, t3, "reviewing");
    expect(deriveRunStatus(draining)).toBe("running");
    setStatus(nodes, t3, "passed");
    expect(deriveRunStatus(draining)).toBe("failed");
  });

  it("restarts a failed run but keeps a join blocked until both failed branches are retried", () => {
    const run = startRun();
    setStatus(run.nodes, t0, "passed");
    setStatus(run.nodes, t10, "passed");
    run.nodes[t2] = {
      ...run.nodes[t2]!,
      status: "failed",
      attempt: 2,
      fixCyclesUsed: 2,
      worktreePath: "/old",
      headCommitSha: "deadbeef",
      diffViolations: ["outside scope"],
      blockingReason: "Review failed.",
    };
    const first = applyNodeFailureCascade(compiled, run.nodes, t2);
    setStatus(first, t11, "failed");
    const failed = applyNodeFailureCascade(compiled, first, t11);
    const status = deriveRunStatus({ ...run, nodes: failed });
    expect(status).toBe("failed");
    expect(resetNodeForRetry(compiled, failed, t3).ok).toBe(false);

    const retry = resetNodeForRetry(compiled, failed, t2);
    if (!retry.ok) throw new Error(retry.reason);
    expect(retry.nodes[t2]).toMatchObject({
      status: "pending",
      attempt: 3,
      fixCyclesUsed: 0,
      worktreePath: null,
      headCommitSha: null,
      diffViolations: [],
      blockingReason: null,
    });
    expect(retry.nodes[t3]).toMatchObject({ status: "pending", blockingReason: null });
    expect(failed[t3]?.status).toBe("blocked");
    expect(retry.nodes[merge]?.status).toBe("blocked");
    expect(retry.nodes[final]?.status).toBe("blocked");
    const restarted = { ...run, nodes: retry.nodes, status };
    const resumed = deriveRunStatus(restarted);
    expect(resumed).toBe("running");
    expect(selectNextDispatchableNodes(compiled, { ...restarted, status: resumed })).toEqual([t2]);

    const other = resetNodeForRetry(compiled, retry.nodes, t11);
    if (!other.ok) throw new Error(other.reason);
    for (const id of [t12, t13, merge, final]) {
      expect(other.nodes[id]).toMatchObject({ status: "pending", blockingReason: null });
    }
    const both = { ...run, nodes: other.nodes };
    expect(selectNextDispatchableNodes(compiled, both)).toEqual([t11, t2]);
  });

  it("keeps a join blocked after retry when its other parent was cancelled", () => {
    const t1 = PlanThreadId.make("T1");
    const t4 = PlanThreadId.make("T4");
    const plan = {
      threads: [t1, t2, t3, t4].map((id) => ({ id })),
      edges: [
        { from: t1, to: t4 },
        { from: t2, to: t4 },
      ],
      waves: [[t1, t2, t3], [t4]],
      criticalPath: [t1, t4],
    };
    const nodes = initExecutionRunNodes(plan);
    setStatus(nodes, t1, "failed");
    setStatus(nodes, t2, "cancelled");
    setStatus(nodes, t3, "failed");
    const failed = applyNodeFailureCascade(plan, nodes, t1);
    const retry = resetNodeForRetry(plan, failed, t1);
    if (!retry.ok) throw new Error(retry.reason);

    const run = { nodes: retry.nodes, status: "running", maxConcurrency: 2 } as const;
    expect(selectNextDispatchableNodes(plan, run)).toEqual([t1]);
    setStatus(run.nodes, t1, "passed");
    expect(run.nodes[t4]?.status).toBe("blocked");
    expect(selectNextDispatchableNodes(plan, run)).toEqual([]);
    expect(deriveRunStatus(run)).toBe("failed");
  });

  it("allows explicit blocked retries only after every direct input passes", () => {
    const { nodes } = startRun();
    for (const { id } of compiled.threads) setStatus(nodes, id, "passed");
    setStatus(nodes, merge, "blocked");
    setStatus(nodes, final, "blocked");
    setStatus(nodes, t10, "running");
    expect(resetNodeForRetry(compiled, nodes, merge).ok).toBe(false);
    expect(resetNodeForRetry(compiled, nodes, t10).ok).toBe(false);
    setStatus(nodes, t10, "passed");
    expect(resetNodeForRetry(compiled, nodes, t10).ok).toBe(false);
    const retry = resetNodeForRetry(compiled, nodes, merge);
    if (!retry.ok) throw new Error(retry.reason);
    expect(retry.nodes[merge]?.attempt).toBe(nodes[merge]!.attempt + 1);
    expect(retry.nodes[final]?.attempt).toBe(nodes[final]!.attempt);
    expect(resetNodeForRetry(compiled, retry.nodes, merge).ok).toBe(false);
  });

  it("pauses new dispatch, resumes at the ready frontier and never revives cancellation", () => {
    const run = startRun();
    for (const { id } of compiled.threads) setStatus(run.nodes, id, "passed");
    setStatus(run.nodes, final, "pending");
    const paused = { ...run, status: "paused" } as const;
    expect(selectNextDispatchableNodes(compiled, paused)).toEqual([]);
    expect(deriveRunStatus(paused)).toBe("paused");
    expect(selectNextDispatchableNodes(compiled, run)).toEqual([final]);
    const cancelled = { ...run, status: "cancelled" } as const;
    expect(selectNextDispatchableNodes(compiled, cancelled)).toEqual([]);
    expect(deriveRunStatus(cancelled)).toBe("cancelled");
    setStatus(run.nodes, final, "handoff");
    expect(deriveRunStatus(run)).toBe("running");
    setStatus(run.nodes, final, "passed");
    expect(deriveRunStatus(run)).toBe("completed");
    expect(deriveRunStatus(cancelled)).toBe("cancelled");
  });
});
