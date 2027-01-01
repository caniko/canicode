import {
  BUILTIN_MODEL_ROLES,
  DEFAULT_BUDGET,
  GraphAnalysis,
  Pin,
  PlanDocument,
  PlanThreadId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { decodeSync } from "effect/Schema";
import { assert, expect, it } from "vite-plus/test";
import { solveDag } from "./dag.ts";
import { validateOwnership } from "./ownership.ts";
import { applyPlanEdit, type PlanSourcePatch } from "./patch.ts";
import { generatePlanningPrompt } from "./prompt.ts";
import { scanPlan } from "./scan.ts";

const prompt = generatePlanningPrompt({
  roles: BUILTIN_MODEL_ROLES,
  budget: DEFAULT_BUDGET,
  reviewPolicy: {
    freshContext: true,
    inputs: ["acceptance", "ownedDiff", "testOutput"],
    maxPasses: 1,
    maxFixCycles: 2,
  },
  handoffMaxWords: 250,
});
const example = prompt.split("\nExample:\n")[1];
assert.isDefined(example);

const t0 = PlanThreadId.make("T0");
const t1 = PlanThreadId.make("T1");
const merge = PlanThreadId.make("SI1");
const gate = PlanThreadId.make("FINAL");
const serial = [[t0], [t1], [merge], [gate]];
const parallel = [[t0], [t1, merge], [gate]];
const decodeDocument = decodeSync(PlanDocument);

function analyze(source: string) {
  const document = scanPlan(source);
  const graph = solveDag(document);
  const ownership = validateOwnership(document, graph);
  return { source, document, graph, ownership };
}

it("accepts the generated example without scanner, graph or ownership diagnostics", () => {
  const { document, graph, ownership } = analyze(example);
  expect(document.diagnostics).toEqual([]);
  expect(graph.diagnostics).toEqual([]);
  expect(graph.waves).toEqual(serial);
  expect(ownership).toEqual([]);
});

it("recomputes concurrent writes from edited dependencies and paths, not the old Wave Map", () => {
  const initial = analyze(example);
  function edit(plan: typeof initial, patch: PlanSourcePatch) {
    const document = decodeDocument(plan.document);
    const result = applyPlanEdit(plan.source, document, patch);
    assert.isTrue(result.ok);
    const next = analyze(result.source);
    expect(next.document.diagnostics.filter((d) => d.code !== "summary")).toEqual([]);
    expect(next.graph.diagnostics).toEqual([]);
    return next;
  }

  const joined = edit(initial, {
    kind: "update-thread",
    threadId: gate,
    changes: { dependsOn: [t1, merge] },
  });
  const fork = edit(joined, {
    kind: "update-thread",
    threadId: merge,
    changes: { dependsOn: [t0], readOnlyRefs: [] },
  });
  expect(fork.graph.waves).toEqual(parallel);
  expect(fork.ownership).toEqual([]);
  const refreshed = edit(fork, {
    kind: "refresh-summary",
    waves: fork.graph.waves,
    originalSource: fork.source,
  });
  expect(refreshed.document.diagnostics).toEqual([]);
  expect(refreshed.document.threads).toEqual(fork.document.threads);
  expect(refreshed.document.summary.map((row) => row.waveDependsOn)).toEqual([
    "0 / None",
    "1 / T0",
    "1 / T0",
    "2 / T1, SI1",
  ]);

  const integration = fork.document.threads.find((node) => node.id === merge);
  assert.isDefined(integration);
  expect(
    applyPlanEdit(fork.source, fork.document, {
      kind: "update-thread",
      threadId: merge,
      changes: { prompt: integration.prompt.replace("index.ts", "impl.ts") },
    }),
  ).toEqual({ ok: false, reason: "invalid" });

  const collision = edit(refreshed, {
    kind: "update-thread",
    threadId: merge,
    changes: { ownedFiles: ["index.ts", "impl.ts"] },
  });
  expect(collision.document.threads.find((node) => node.id === merge)?.filesToEditCreate).toEqual([
    "index.ts",
    "impl.ts",
  ]);
  expect(collision.ownership).toMatchObject([
    { code: "conflict", severity: "error", threadId: merge, relatedIds: [t1], field: "ownedFiles" },
  ]);
  const wireDocument = decodeDocument(collision.document);
  const wireGraph = decodeSync(GraphAnalysis)(collision.graph);
  expect(solveDag(wireDocument).waves).toEqual(parallel);
  expect(validateOwnership(wireDocument, wireGraph)).toEqual(collision.ownership);

  const ordered = edit(collision, {
    kind: "update-thread",
    threadId: merge,
    changes: { dependsOn: [t1] },
  });
  expect(ordered.graph.waves).toEqual(serial);
  expect(ordered.ownership).toEqual([]);

  const reopened = edit(ordered, {
    kind: "update-thread",
    threadId: merge,
    changes: { dependsOn: [t0] },
  });
  expect(reopened.graph.waves).toEqual(parallel);
  expect(reopened.ownership).toEqual(collision.ownership);

  const separate = edit(reopened, {
    kind: "update-thread",
    threadId: merge,
    changes: { ownedFiles: ["index.ts"] },
  });
  expect(separate.graph.waves).toEqual(parallel);
  expect(separate.ownership).toEqual([]);
});

it("rejects path edits that would silently change the scope inside the prompt", () => {
  const document = decodeDocument(scanPlan(example));
  for (const changes of [
    { ownedFiles: ["index.ts", "impl.ts (edit)"] },
    { readOnlyRefs: ["index.ts (new)"] },
  ]) {
    expect(
      applyPlanEdit(example, document, { kind: "update-thread", threadId: merge, changes }),
    ).toEqual({ ok: false, reason: "invalid" });
  }
});

it("keeps dependencies packed into Wave when editing the declared wave alone", () => {
  const source = example.replace("Wave/Depends On:** 1 / T0", "Wave:** 1 / T0");
  const document = scanPlan(source);
  expect(document.diagnostics).toEqual([]);
  const result = applyPlanEdit(source, decodeDocument(document), {
    kind: "update-thread",
    threadId: t1,
    changes: { declaredWave: 2 },
  });
  assert.isTrue(result.ok);
  const next = analyze(result.source);
  expect(next.document.threads.find((node) => node.id === t1)).toMatchObject({
    declaredWave: 2,
    dependsOn: [t0],
  });
  expect(next.graph.diagnostics).toEqual([]);
  expect(next.graph.waves).toEqual(serial);
});

it("rejects a prompt whose truncated file list would hide an extra write", () => {
  const document = scanPlan(example);
  const node = document.threads.find((thread) => thread.id === merge);
  assert.isDefined(node);
  const ownedFiles = ["index.ts", "a.ts", "b.ts", "c.ts", "d.ts"];
  const prompt = node.prompt.replace("index.ts", [...ownedFiles, "extra.ts"].join(", "));
  expect(
    applyPlanEdit(example, document, {
      kind: "update-thread",
      threadId: merge,
      changes: { ownedFiles, prompt },
    }),
  ).toEqual({ ok: false, reason: "invalid" });
});

it("accepts resolved pins in the refreshed Wave Map without rewriting role declarations", () => {
  const { document, graph } = analyze(example);
  const pin = Pin.make([ProviderInstanceId.make("local"), "vendor/check", "high"]);
  const result = applyPlanEdit(example, document, {
    kind: "refresh-summary",
    waves: graph.waves,
    models: new Map([[t1, { run: pin, review: pin }]]),
  });
  assert.isTrue(result.ok);
  const refreshed = scanPlan(result.source);
  expect(refreshed.diagnostics).toEqual([]);
  expect(refreshed.threads).toEqual(document.threads);
  expect(refreshed.summary.find((row) => row.id === t1)).toMatchObject({
    runModel: JSON.stringify(pin),
    reviewModel: JSON.stringify(pin),
  });
  expect(scanPlan(result.source.replace(JSON.stringify(pin), "@other")).diagnostics).toMatchObject([
    { code: "summary", threadId: t1 },
  ]);
});

it("locates dependency errors at the combined wave field even when it follows other metadata", () => {
  const source = example
    .replace("- **Wave/Depends On:** 1 / T0\n", "")
    .replace("- **Owned Files:** impl.ts", "$&\n- **Wave/Depends On:** 1 / T9");
  const { graph } = analyze(source);
  const error = graph.diagnostics.find((d) => d.code === "dependency");
  assert.isDefined(error);
  expect(error.field).toBe("waveDependsOn");
  expect(source.split("\n")[error.line - 1]).toBe("- **Wave/Depends On:** 1 / T9");
});
