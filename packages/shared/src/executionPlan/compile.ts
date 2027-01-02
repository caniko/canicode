import {
  type BudgetConfig,
  CompiledExecutionPlan,
  type CompiledThread,
  type EnvironmentId,
  type ExecutionPlanGraph,
  type ParseDiagnostic,
  type ProjectId,
  type ReviewPolicy,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ExecutionPlanGraph as ParsedGraph } from "./document.ts";
import { PLAN_LIMITS } from "./grammar.ts";

const reviewPolicy: ReviewPolicy = {
  freshContext: true,
  inputs: ["acceptance", "ownedDiff", "testOutput"],
  maxPasses: 1,
  maxFixCycles: 2,
};
const handoffMaxWords = 250;
const taskLimitMessage = "Rendered task exceeds 120,000 UTF-16 units.";
const decodePlan = Schema.decodeUnknownOption(CompiledExecutionPlan);

function fileList(files: readonly string[]) {
  return files.length ? `- ${files.join("\n- ")}` : "None";
}

function tryRenderTask(thread: CompiledThread, budget: BudgetConfig) {
  const { selection, effort } = thread.review;
  const task = `${thread.displayLabel}: ${thread.title}

${thread.prompt}

Task boundaries (authoritative):
Owned files (edit only these; reads are unrestricted):
${fileList(thread.ownedFiles)}
Reference files (starting points; read other relevant files freely without asking):
${fileList(thread.readOnlyRefs)}

Context budget (tokens): estimated peak ${thread.estPeakContext}, target ${budget.target}.
Prepare a handoff at ${budget.handoff}. Stop at ${budget.stop}. Ceiling: ${budget.ceiling}. Window: ${budget.window}.
Keep the handoff manifest to ${handoffMaxWords} words or fewer.

Review: ${selection.instanceId} / ${selection.model} ${effort}, fresh context with no inherited conversation history.
Send only the acceptance criteria and contracts, owned-file diff, and targeted test output.
Maximum review passes: ${reviewPolicy.maxPasses}. Maximum fix cycles: ${reviewPolicy.maxFixCycles}. Re-run targeted tests after fixes.`;
  return task.length <= PLAN_LIMITS.maxTaskChars ? task : undefined;
}

export function renderTask(thread: CompiledThread, budget: BudgetConfig): string {
  const task = tryRenderTask(thread, budget);
  if (task === undefined) throw new RangeError(taskLimitMessage);
  return task;
}

function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key in value) {
      if (Object.hasOwn(value, key)) freezeTree(value[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function failure(issue: Omit<ParseDiagnostic, "severity" | "column">) {
  return { ok: false, diagnostics: [{ ...issue, severity: "error", column: 1 }] } as const;
}

export function compileExecutionPlan(
  graph: ExecutionPlanGraph,
  target: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    rolesRevision: number;
    policySnapshot: string | null;
  },
):
  | { ok: true; compiled: CompiledExecutionPlan }
  | { ok: false; diagnostics: readonly ParseDiagnostic[] } {
  const { diagnostics, routes }: Partial<ParsedGraph> = graph;
  if (diagnostics?.some((issue) => issue.severity === "error")) return { ok: false, diagnostics };
  if (!diagnostics || !routes?.get) {
    return failure({
      code: "role",
      line: 1,
      message: "The graph has no parse results or resolved routes.",
      fix: "Parse the source again with the current routing context.",
    });
  }

  const { document, analysis } = graph;
  const threads: CompiledThread[] = [];
  for (const [index, thread] of document.threads.entries()) {
    const route = routes.get(thread.id);
    if (!route?.run || !route.review) {
      return failure({
        code: "role",
        line: document.sourceMap.threads[index]!.header.line,
        threadId: thread.id,
        message: `${thread.id} needs both a run model and a review model.`,
        fix: "Resolve both model assignments before compiling.",
      });
    }
    threads.push({ ...thread, run: route.run, review: route.review });
  }

  // Struct decoding projects the wire fields and detaches nested arrays and selections before freeze.
  const result = decodePlan({
    ...analysis,
    version: 1,
    environmentId: target.environmentId,
    projectId: target.projectId,
    rolesRevision: target.rolesRevision,
    policySnapshot: target.policySnapshot,
    title: document.title,
    budget: document.budget,
    reviewPolicy,
    handoffMaxWords,
    threads,
  } satisfies CompiledExecutionPlan);
  if (Option.isNone(result)) {
    return failure({
      code: "format",
      line: 1,
      message: "The compiled plan does not match the execution plan schema.",
      fix: "Check the plan title, target, model assignments and thread references.",
    });
  }

  const compiled = result.value;
  for (const [index, thread] of compiled.threads.entries()) {
    if (tryRenderTask(thread, compiled.budget) === undefined) {
      return failure({
        code: "limit",
        line: document.sourceMap.threads[index]!.prompt.line,
        threadId: thread.id,
        field: "prompt",
        message: taskLimitMessage,
        fix: "Shorten the prompt or split the thread.",
      });
    }
  }
  return { ok: true, compiled: freezeTree(compiled) };
}
