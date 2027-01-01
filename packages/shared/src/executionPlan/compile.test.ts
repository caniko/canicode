import {
  CompiledExecutionPlan,
  EnvironmentId,
  ProjectId,
  RoutingContext,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { compileExecutionPlan, renderTask } from "./compile.ts";
import { parsePlanDocument } from "./document.ts";

const decodePlan = Schema.decodeUnknownSync(CompiledExecutionPlan);
const context = Schema.decodeUnknownSync(RoutingContext)({
  catalog: ["tools/builder", "tools/reviewer"].map((model) => ({
    instanceId: "local",
    model,
    optionDescriptors: [
      {
        id: "thinking",
        label: "Thinking",
        type: "select",
        role: "reasoning",
        options: [
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra high" },
        ],
      },
    ],
  })),
  defaults: [
    ...["contract_architect", "worker_standard", "integrator"].map((role) => ({
      role,
      pin: ["local", "tools/builder", "high"],
    })),
    { role: "reviewer_standard", pin: ["local", "tools/reviewer", "xhigh"] },
  ],
  rolesRevision: 7,
  policySnapshot: "policy-v2",
});
const target = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("events"),
  rolesRevision: context.rolesRevision,
  policySnapshot: context.policySnapshot,
};

function thread(
  label: string,
  objective: string,
  wave: string,
  role: string,
  owned: string,
  refs: string,
  peak = "100K",
) {
  return `**${label}: ${objective}**
- **Wave / Depends On:** ${wave}
- **Run Thread With:** @${role}
- **Review Subagent Model:** @reviewer_standard
- **Owned Files:** ${owned}
- **Est. Peak Context:** ${peak}
\`\`\`text
Objective: ${objective}.
Files to Edit/Create: ${owned}
Read-Only Reference Files & Symbols: ${refs}
Verification Commands: pnpm test events
End-of-Cycle Review: Fresh-context review with @reviewer_standard, max 2 fix cycles.
\`\`\``;
}

const source = `# Event delivery
## Section A: Wave Map
| Thread ID | Wave / Depends On | Owned Files | Est. Peak Context | Run Thread With | Review Subagent Model |
| --- | --- | --- | --- | --- | --- |
| T0 | 0 / None | 1 | 100K | @contract_architect | @reviewer_standard |
| T1 | 1 / T0 | 1 | 180K | @worker_standard | @reviewer_standard |
| T2 | 1 / T0 | 1 | 100K | @worker_standard | @reviewer_standard |
| SI1 | 2 / T1, T2 | 1 | 100K | @integrator | @reviewer_standard |
| FINAL | 3 / SI1 | 1 | 100K | @integrator | @reviewer_standard |

## Section B: Contract Freeze
${thread("Thread 0", "Define the event contract", "0 / None", "contract_architect", "src/event.ts", "src/base.ts")}

## Section C: Micro-Threads
${thread("Thread 1", "Encode events", "1 / T0", "worker_standard", "src/encode.ts", "src/event.ts", "180K")}
${thread("Thread 2", "Decode events", "1 / T0", "worker_standard", "src/decode.ts", "src/event.ts")}

## Section D: Subsystem Integrations
${thread("Subsystem Integration 1", "Wire the codec", "2 / T1, T2", "integrator", "src/index.ts", "src/encode.ts, src/decode.ts")}

## Section E: Final Gate
${thread("Final Thread", "Verify round trips", "3 / SI1", "integrator", "src/index.test.ts", "src/index.ts")}`;

describe("compileExecutionPlan", () => {
  it("compiles all stages despite a handoff warning and freezes only the decoded snapshot", () => {
    const graph = parsePlanDocument(source, context);
    expect(graph.diagnostics).toMatchObject([
      { code: "budget", severity: "warning", threadId: "T1" },
    ]);
    const node = graph.document.threads[1]!;
    const route = graph.routes.get(node.id)!;
    Object.assign(node, { runtimeId: "runtime-only" });
    Object.assign(route.review.selection, { credential: "private-only" });
    Object.assign(graph.analysis, { uiState: "preview-only" });
    const result = compileExecutionPlan(graph, target);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const { compiled } = result;
    expect(compiled).toMatchObject({
      ...target,
      title: "Event delivery",
      waves: [["T0"], ["T1", "T2"], ["SI1"], ["FINAL"]],
      initialFrontier: ["T0"],
      criticalPath: ["T0", "T1", "SI1", "FINAL"],
      maxParallelism: 2,
    });
    const worker = compiled.threads[1]!;
    expect(worker.run.selection.model).toBe("tools/builder");
    expect(worker.review.selection).toMatchObject({
      model: "tools/reviewer",
      options: [{ id: "thinking", value: "xhigh" }],
    });
    const serialized = JSON.stringify(compiled);
    expect(serialized).not.toMatch(
      /runtime-only|private-only|preview-only|sourceMap|runHint|declaredWave/,
    );
    expect(decodePlan(JSON.parse(serialized))).toStrictEqual(compiled);
    expect(Object.isFrozen(compiled)).toBe(true);
    expect(Object.isFrozen(compiled.waves[1])).toBe(true);
    expect(Object.isFrozen(worker.review.selection.options![0])).toBe(true);
    expect(Object.isFrozen(route.review.selection)).toBe(false);
    expect(worker.ownedFiles).not.toBe(node.ownedFiles);
    expect(compiled.budget).not.toBe(graph.document.budget);

    const task = renderTask(worker, compiled.budget);
    expect(task).toContain(node.prompt);
    expect(task).toContain(
      "- src/encode.ts\nReference files (starting points; read other relevant files freely without asking):\n- src/event.ts",
    );
    expect(task).toContain("reads are unrestricted");
    for (const limit of Object.values(compiled.budget)) expect(task).toContain(String(limit));
    expect(task).toContain("tools/reviewer xhigh");
    expect(task).toContain("fresh context");
    expect(task).toContain("Maximum review passes: 1. Maximum fix cycles: 2.");
  });

  it.each([
    ["glob", source.replaceAll("src/encode.ts", "src/*.ts")],
    ["cycle", source.replace("**Wave / Depends On:** 1 / T0", "**Wave / Depends On:** 1 / SI1")],
    ["budget", source.replaceAll("180K", "210K")],
  ])("rejects %s errors even with resolved routes", (code, input) => {
    const graph = parsePlanDocument(input, context);
    expect(graph.routes.size).toBe(5);
    const result = compileExecutionPlan(graph, target);
    expect(result).toMatchObject({
      ok: false,
      diagnostics: expect.arrayContaining([expect.objectContaining({ severity: "error", code })]),
    });
  });

  it("blocks an unconfigured reviewer", () => {
    const missing = parsePlanDocument(source, {
      ...context,
      defaults: context.defaults.filter(({ role }) => role !== "reviewer_standard"),
    });
    expect(compileExecutionPlan(missing, target)).toMatchObject({
      ok: false,
      diagnostics: expect.arrayContaining([expect.objectContaining({ field: "reviewModel" })]),
    });
  });

  it.each(["run", "review"])("blocks a missing %s assignment even without parse errors", (side) => {
    const graph = parsePlanDocument(source, context);
    Reflect.deleteProperty(graph.routes.get(graph.document.threads[0]!.id)!, side);
    expect(compileExecutionPlan(graph, target)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "role", threadId: "T0" }],
    });
  });

  it("returns a diagnostic instead of publishing a schema-invalid target", () => {
    const graph = parsePlanDocument(source, context);
    expect(compileExecutionPlan(graph, { ...target, rolesRevision: -1 })).toMatchObject({
      ok: false,
      diagnostics: [{ code: "format", severity: "error" }],
    });
  });

  it("counts UTF-16 units including the rendered envelope and never truncates the prompt", () => {
    const result = compileExecutionPlan(parsePlanDocument(source, context), target);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const { threads, budget } = result.compiled;
    const room = 120000 - renderTask(threads[0]!, budget).length;
    const padding = "𝑥".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
    const padded = source.replace("Objective: ", `Objective: ${padding}`);
    const atLimit = compileExecutionPlan(parsePlanDocument(padded, context), target);
    if (!atLimit.ok) throw new Error(JSON.stringify(atLimit.diagnostics));
    const thread = atLimit.compiled.threads[0]!;
    expect(renderTask(thread, budget)).toHaveLength(120000);
    expect(() => renderTask({ ...thread, prompt: thread.prompt + "x" }, budget)).toThrow(
      RangeError,
    );

    const over = parsePlanDocument(padded.replace("Objective: ", "Objective: x"), context);
    expect(over.diagnostics.some(({ severity }) => severity === "error")).toBe(false);
    expect(compileExecutionPlan(over, target)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "limit", threadId: "T0", field: "prompt" }],
    });
  });
});
