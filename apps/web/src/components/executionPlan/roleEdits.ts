import type { ExecutionPlanGraph, ModelRoleId, Pin, PlanThreadId } from "@t3tools/contracts";
import { applyPlanEdit, scanPlan } from "@t3tools/shared/executionPlan";
import { equals } from "effect/Equal";

// Markdown represents a global remap with individual pins. Only pins written by
// this editor and still unchanged may be replaced by a subsequent remap or reset.
export interface RoleOverride {
  role: ModelRoleId;
  pin: Pin;
  run: Set<PlanThreadId>;
  review: Set<PlanThreadId>;
}

export function roleGraph(
  graph: ExecutionPlanGraph,
  overrides: readonly RoleOverride[],
): ExecutionPlanGraph {
  if (!overrides.length) return graph;
  const threads = graph.document.threads.map((thread) => {
    const run = overrides.find((o) => o.run.has(thread.id) && equals(o.pin, thread.runModel));
    const review = overrides.find(
      (o) => o.review.has(thread.id) && equals(o.pin, thread.reviewModel),
    );
    if (!run && !review) return thread;
    const { runModel, reviewModel, ...fields } = thread;
    return {
      ...fields,
      ...(run ? { runRole: run.role } : runModel && { runModel }),
      ...(review ? { reviewRole: review.role } : reviewModel && { reviewModel }),
    };
  });
  return { ...graph, document: { ...graph.document, threads, roles: overrides } };
}

export function remap(
  source: string,
  graph: ExecutionPlanGraph,
  logical: ExecutionPlanGraph,
  role: ModelRoleId,
  pin: Pin | null,
) {
  const run = new Set<PlanThreadId>();
  const review = new Set<PlanThreadId>();
  let next = source;
  for (const [index, thread] of logical.document.threads.entries()) {
    const original = graph.document.threads[index];
    const changeRun = thread.runRole === role && !thread.runModel;
    const changeReview = thread.reviewRole === role && !thread.reviewModel;
    if (changeRun) run.add(thread.id);
    if (changeReview) review.add(thread.id);
    const resetRun = changeRun && original?.runModel;
    const resetReview = changeReview && original?.reviewModel;
    if (!resetRun && !resetReview) continue;
    const restored = applyPlanEdit(next, next === source ? graph.document : scanPlan(next), {
      kind: "update-thread",
      threadId: thread.id,
      changes: {
        ...(resetRun && { runModel: role }),
        ...(resetReview && { reviewModel: role }),
      },
    });
    if (!restored.ok) return null;
    next = restored.source;
  }
  if (!pin) return { source: next, override: null };
  const patch = applyPlanEdit(next, next === source ? graph.document : scanPlan(next), {
    kind: "remap-role",
    role,
    to: pin,
  });
  return patch.ok ? { source: patch.source, override: { role, pin, run, review } } : null;
}
