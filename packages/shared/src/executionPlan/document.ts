import type {
  BudgetConfig,
  ExecutionPlanGraph as ContractGraph,
  ParseDiagnostic,
  PlanThreadId,
  RoutingContext,
} from "@t3tools/contracts";

import { solveDag } from "./dag.ts";
import { PLAN_LIMITS } from "./grammar.ts";
import { validateOwnership } from "./ownership.ts";
import { resolveRoutes, type Routes } from "./roles.ts";
import { scanPlan } from "./scan.ts";

// Diagnostics and resolved selections belong to this parse, not the wire graph.
export interface ExecutionPlanGraph extends ContractGraph {
  readonly diagnostics: readonly ParseDiagnostic[];
  readonly routes: Routes;
}

function budgetLimit(peak: number, budget: BudgetConfig) {
  if (peak > budget.window) return "window";
  if (peak >= budget.ceiling) return "ceiling";
  if (peak >= budget.stop) return "stop";
  if (peak >= budget.handoff) return "handoff";
  if (peak > budget.target) return "target";
  return undefined;
}

export function parsePlanDocument(source: string, context: RoutingContext): ExecutionPlanGraph {
  const diagnostics: ParseDiagnostic[] = [];
  function report(issue: ParseDiagnostic) {
    if (diagnostics.length < PLAN_LIMITS.maxDiagnostics) {
      diagnostics.push(issue);
    } else if (diagnostics.at(-1)?.field !== "diagnostics") {
      diagnostics[diagnostics.length - 1] = {
        code: "limit",
        severity: "error",
        field: "diagnostics",
        line: issue.line,
        column: issue.column,
        message: `More than ${PLAN_LIMITS.maxDiagnostics} diagnostics.`,
        fix: "Resolve earlier diagnostics and parse again.",
      };
    }
  }

  const { diagnostics: scanned, ...document } = scanPlan(source);
  for (const issue of scanned) {
    if (issue.code !== "summary" && issue.field !== "diagnostics") report(issue);
  }
  const { diagnostics: dependencies, ...analysis } = solveDag(document);
  for (const issue of dependencies) if (issue.code !== "duplicate_id") report(issue);
  for (const issue of validateOwnership(document, analysis)) report(issue);

  const { budget, threads, sourceMap } = document;
  for (const [index, thread] of threads.entries()) {
    const peak = thread.estPeakContext;
    const limit = budgetLimit(peak, budget);
    if (!limit) continue;
    const location = sourceMap.threads[index]!;
    report({
      code: "budget",
      severity: peak >= budget.stop ? "error" : "warning",
      threadId: thread.id,
      field: "estPeakContext",
      line: (location.fields["estPeakContext"] ?? location.metadata).line,
      column: 1,
      message: `${thread.id}: ${peak} tokens ${peak > budget[limit] ? "exceeds" : "reaches"} the ${limit} of ${budget[limit]}.`,
      fix: peak >= budget.stop ? "Split the thread." : "Reduce scope or plan a handoff.",
    });
  }

  // The scanner already compares each row's six cells with the thread metadata.
  for (const issue of scanned) if (issue.code === "summary") report(issue);
  const { sectionA } = sourceMap;
  if (sectionA.end > sectionA.start) {
    const listed = new Set<PlanThreadId>();
    function drift(threadId: PlanThreadId, line: number, message: string) {
      report({
        code: "summary",
        severity: "warning",
        field: "sectionA",
        threadId,
        line,
        column: 1,
        message,
        fix: "Refresh Section A from the thread metadata.",
      });
    }
    for (const { id, span } of document.summary) {
      if (listed.has(id)) drift(id, span.line, `Repeated Wave Map row for ${id}.`);
      listed.add(id);
    }
    for (const { id } of threads) {
      if (!listed.has(id)) drift(id, sectionA.line, `Missing Wave Map row for ${id}.`);
    }
  }

  const { routes, diagnostics: routing } = resolveRoutes(document, context);
  for (const issue of routing) report(issue);
  const overflow = scanned.at(-1);
  if (overflow?.field === "diagnostics") report(overflow);
  return { document, analysis, diagnostics, routes };
}
