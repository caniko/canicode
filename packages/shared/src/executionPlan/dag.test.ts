import {
  DEFAULT_BUDGET,
  ModelRoleId,
  type PlanDocument,
  PlanThreadId,
  type ThreadNode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { runnableFrontier, solveDag } from "./dag.ts";

const id = (value: string) => PlanThreadId.make(value);
const sections = { contract: "B", micro: "C", merge: "D", gate: "E" } as const;

function thread(name: string, ...dependencies: string[]): ThreadNode {
  const kind =
    name === "T0"
      ? "contract"
      : name === "FINAL"
        ? "gate"
        : name.startsWith("SI")
          ? "merge"
          : "micro";
  return {
    id: id(name),
    displayLabel: name,
    title: name,
    kind,
    section: sections[kind],
    dependsOn: dependencies.map(id),
    ownedFiles: [],
    readOnlyRefs: [],
    estPeakContext: 0,
    runWhy: "",
    reviewWhy: "",
    prompt: "",
    declaredWave: null,
    runRole: ModelRoleId.make("worker_standard"),
    reviewRole: ModelRoleId.make("reviewer_standard"),
    reviewFresh: true,
  };
}

function plan(...threads: ThreadNode[]): PlanDocument {
  const sectionA = { start: 0, end: 1, line: 1 };
  return {
    title: "Plan",
    budget: DEFAULT_BUDGET,
    roles: [],
    threads,
    sourceMap: {
      sectionA,
      threads: threads.map((_, i) => {
        const span = { start: 10 * i + 2, end: 10 * i + 9, line: 2 * i + 2 };
        return {
          section: span,
          header: span,
          metadata: span,
          prompt: span,
          fields: { dependsOn: { ...span, line: span.line + 1 } },
        };
      }),
    },
  };
}

function parallel(count: number, ...groups: number[][]) {
  const micros = Array.from({ length: count }, (_, i) => thread(`T${i + 1}`));
  const merges = groups.map((group, i) => thread(`SI${i + 1}`, ...group.map((n) => `T${n}`)));
  const covered = new Set(merges.flatMap((merge) => merge.dependsOn));
  const terminals = [...merges, ...micros.filter((micro) => !covered.has(micro.id))];
  return solveDag(plan(...micros, ...merges, thread("FINAL", ...terminals.map((node) => node.id))));
}

describe("solveDag", () => {
  it("keeps cross-wave edges, deduplicates before leveling and separates degrees from reachability", () => {
    const result = solveDag(
      plan(
        thread("T5", "T2", "T1", "T2"),
        thread("T10", "T1"),
        thread("T0"),
        thread("T2", "T1"),
        thread("T1", "T0"),
        thread("FINAL", "T10", "T5"),
      ),
    );
    expect(result.diagnostics).toMatchObject([
      { code: "dependency", severity: "warning", threadId: "T5", line: 3 },
    ]);
    expect(result.edges.filter((edge) => edge.to === "T5")).toEqual([
      { from: "T1", to: "T5" },
      { from: "T2", to: "T5" },
    ]);
    expect(result.initialFrontier).toEqual(["T0"]);
    expect(result.waves).toEqual([["T0"], ["T1"], ["T2", "T10"], ["T5"], ["FINAL"]]);
    expect(result.criticalPath).toEqual(["T0", "T1", "T2", "T5", "FINAL"]);
    expect(result.fanIn.get(id("T5"))).toBe(2);
    expect(result.fanOut.get(id("T1"))).toBe(3);
    expect(result.ancestors.get(id("T5"))).toEqual(new Set(["T0", "T1", "T2"]));
    expect(result.descendants.get(id("T1"))).toEqual(new Set(["T2", "T5", "T10", "FINAL"]));
  });

  it("breaks wave and longest-path ties by numeric ID, then subsystem and gate", () => {
    const result = solveDag(
      plan(
        thread("SI10"),
        thread("T10"),
        thread("SI2"),
        thread("T2"),
        thread("FINAL", "SI10", "SI2", "T10", "T2"),
      ),
    );
    expect(result.waves).toEqual([["T2", "T10", "SI2", "SI10"], ["FINAL"]]);
    expect(result.criticalPath).toEqual(["T2", "FINAL"]);
    expect(result.maxParallelism).toBe(4);
    expect(result.maxMicroParallelism).toBe(2);
  });

  it("reports directed closed witnesses, not sorted SCCs or downstream dependents", () => {
    const result = solveDag(
      plan(
        thread("T2", "T4"),
        thread("T4", "T7"),
        thread("T7", "T2"),
        thread("T3", "T2", "T1"),
        thread("T1"),
        thread("T8", "T9", "T10"),
        thread("T9", "T8"),
        thread("T10", "T8"),
        thread("FINAL", "T3", "T10"),
      ),
    );
    expect(result.cycles).toEqual([
      ["T2", "T7", "T4", "T2"],
      ["T8", "T9", "T8"],
    ]);
    expect(result.cycleMembers).toEqual(["T2", "T4", "T7", "T8", "T9", "T10"]);
    expect(result.blocked).toEqual(["T2", "T3", "T4", "T7", "T8", "T9", "T10", "FINAL"]);
    expect(result.waves).toEqual([["T1"]]);
    expect(result.criticalPath).toEqual(["T1"]);
    expect(result.diagnostics.filter((d) => d.code === "cycle")).toMatchObject([
      { severity: "error", message: expect.stringContaining("T2 -> T7 -> T4 -> T2") },
      { severity: "error", relatedIds: ["T8", "T9", "T8"] },
    ]);
  });

  it("never promotes a missing or self dependency, or its dependents, to a root", () => {
    const result = solveDag(
      plan(
        thread("T1", "T99"),
        thread("T2", "T1"),
        thread("T3", "T3"),
        thread("FINAL", "T2", "T3"),
      ),
    );
    expect(result.initialFrontier).toEqual([]);
    expect(result.blocked).toEqual(["T1", "T2", "T3", "FINAL"]);
    expect(result.cycles).toEqual([["T3", "T3"]]);
    expect(result.diagnostics.filter((d) => d.code === "dependency")).toMatchObject([
      { threadId: "T1", relatedIds: ["T99"], severity: "error" },
      { threadId: "T3", relatedIds: ["T3"], severity: "error" },
    ]);
  });

  it("blocks a second root, its branch and joins with the contract branch", () => {
    const document = plan(
      thread("T0"),
      thread("T1"),
      thread("T2", "T1"),
      thread("FINAL", "T0", "T2"),
    );
    const result = solveDag(document);
    expect(result.initialFrontier).toEqual(["T0"]);
    expect(result.waves).toEqual([["T0"]]);
    expect(result.blocked).toEqual(["T1", "T2", "FINAL"]);
    expect(result.cycleMembers).toEqual([]);
    const state = new Map(document.threads.map(({ id }) => [id, "pending" as const]));
    expect(runnableFrontier({ threads: document.threads, edges: result.edges }, state)).toEqual([
      "T0",
    ]);
  });

  it("retains dependencies across duplicate declarations and releases the ID only once", () => {
    const document = plan(thread("T1"), thread("T2"), thread("T2", "T1"), thread("FINAL", "T2"));
    const result = solveDag(document);
    expect(result.diagnostics).toMatchObject([{ code: "duplicate_id", threadId: "T2", line: 6 }]);
    expect(result.waves).toEqual([["T1"], ["T2"], ["FINAL"]]);
    const graph = { threads: document.threads, edges: result.edges };
    const state = new Map<PlanThreadId, "pending" | "passed">(
      document.threads.map(({ id }) => [id, "pending"]),
    );
    expect(runnableFrontier(graph, state)).toEqual(["T1"]);
    state.set(id("T1"), "passed");
    expect(runnableFrontier(graph, state)).toEqual(["T2"]);
  });

  it("uses an antichain spanning waves to trigger staging even when each wave fits", () => {
    const result = solveDag(
      plan(
        thread("T1"),
        thread("T2"),
        thread("T3"),
        thread("T4", "T1"),
        thread("T5", "T1"),
        thread("T6", "T1"),
        thread("FINAL", "T2", "T3", "T4", "T5", "T6"),
      ),
    );
    expect(result.waves.map((wave) => wave.length)).toEqual([3, 3, 1]);
    expect(result.maxParallelism).toBe(5);
    expect(result.maxMicroParallelism).toBe(5);
    expect(result.diagnostics).toMatchObject([{ code: "stage", severity: "error" }]);
  });

  it("matches through a shared bottleneck, including non-micro intermediates", () => {
    const result = solveDag(
      plan(
        thread("T1"),
        thread("T2"),
        thread("SI1", "T1", "T2"),
        thread("T3", "SI1"),
        thread("T4", "SI1"),
        thread("FINAL", "T3", "T4"),
      ),
    );
    expect(result.maxParallelism).toBe(2);
    expect(result.maxMicroParallelism).toBe(2);
    expect(result.diagnostics).toEqual([]);
  });

  it("requires a sole contract root when present and exactly one reachable terminal FINAL", () => {
    const disconnected = solveDag(plan(thread("T0"), thread("T1"), thread("FINAL", "T0")));
    expect(disconnected.diagnostics).toMatchObject([
      { code: "stage", threadId: "T0", relatedIds: ["T1"] },
      { code: "stage", threadId: "FINAL", relatedIds: ["T1"] },
    ]);
    expect(solveDag(plan(thread("T1"))).diagnostics).toMatchObject([{ code: "stage" }]);
    expect(solveDag(plan(thread("FINAL"), thread("T1", "FINAL"))).diagnostics).toMatchObject([
      { code: "stage", threadId: "FINAL" },
    ]);
    const extra = { ...thread("T1"), kind: "gate" } as const;
    expect(solveDag(plan(extra, thread("FINAL", "T1"))).diagnostics).toMatchObject([
      { code: "stage" },
    ]);
  });

  it("allows four without merges and five only with two triples sharing one input", () => {
    expect(parallel(4).diagnostics).toEqual([]);
    expect(parallel(5).diagnostics).toMatchObject([{ code: "stage", severity: "error" }]);
    expect(parallel(5, [1, 2, 3], [3, 4, 5]).diagnostics).toEqual([]);
    expect(parallel(5, [1, 2, 3], [4, 5]).diagnostics).toMatchObject([{ threadId: "SI2" }]);
    expect(parallel(5, [1, 2, 3], [2, 3, 4, 5]).diagnostics).toContainEqual(
      expect.objectContaining({ code: "stage", relatedIds: ["T2", "T3"] }),
    );
  });

  it("covers nineteen micros in disjoint groups of three or four", () => {
    const groups = [
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 11, 12],
      [13, 14, 15, 16],
    ];
    const valid = parallel(19, ...groups, [17, 18, 19]);
    expect(valid.maxMicroParallelism).toBe(19);
    expect(valid.diagnostics).toEqual([]);
    expect(parallel(19, ...groups, [16, 17, 18]).diagnostics).toMatchObject([
      { code: "stage", relatedIds: ["T16", "T19"] },
    ]);
  });

  it("preserves a handoff consumed by a micro in the next subsystem", () => {
    const result = solveDag(
      plan(
        thread("T1"),
        thread("T2"),
        thread("T3"),
        thread("T4"),
        thread("T5"),
        thread("SI1", "T1", "T2", "T3"),
        thread("T6", "SI1"),
        thread("SI2", "T4", "T5", "T6"),
        thread("FINAL", "SI2"),
      ),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.waves).toEqual([
      ["T1", "T2", "T3", "T4", "T5"],
      ["SI1"],
      ["T6"],
      ["SI2"],
      ["FINAL"],
    ]);
  });
});

it("runs pending threads as soon as their own inputs pass without a wave barrier", () => {
  const document = plan(
    thread("T10"),
    thread("T2"),
    thread("T1"),
    thread("T3", "T1"),
    thread("T4", "T2", "T1"),
    thread("FINAL", "T3", "T4", "T10"),
  );
  const { edges } = solveDag(document);
  const graph = { threads: document.threads, edges };
  const statuses = ["running", "failed", "blocked", "passed"] as const;
  const state = new Map<PlanThreadId, "pending" | (typeof statuses)[number]>(
    document.threads.map((node) => [node.id, "pending"]),
  );
  expect(runnableFrontier(graph, state)).toEqual(["T1", "T2", "T10"]);
  state.set(id("T1"), "passed");
  for (const status of statuses) {
    state.set(id("T2"), status);
    expect(runnableFrontier(graph, state)).toEqual(
      status === "passed" ? ["T3", "T4", "T10"] : ["T3", "T10"],
    );
  }
  state.delete(id("T1"));
  state.set(id("T2"), "pending");
  expect(runnableFrontier(graph, state)).toEqual(["T2", "T10"]);
});
