import {
  DEFAULT_BUDGET,
  ModelRoleId,
  PlanThreadId,
  type ExecutionPlanGraph,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { layoutPlan } from "./layout";

const role = ModelRoleId.make("worker_standard");
const span = { start: 0, end: 0, line: 1 };
const id = (n: number) => PlanThreadId.make(`T${n}`);

function fixture(
  waves: number[][],
  pairs: [number, number][],
  blocked: number[] = [],
): ExecutionPlanGraph {
  const edges = pairs.map(([from, to]) => ({ from: id(from), to: id(to) }));
  const threads = [...waves.flat(), ...blocked].map(id).map((threadId) => ({
    id: threadId,
    displayLabel: threadId,
    title: `Task ${threadId}`,
    kind: "micro" as const,
    section: "C" as const,
    declaredWave: null,
    dependsOn: edges.filter((edge) => edge.to === threadId).map((edge) => edge.from),
    ownedFiles: [],
    readOnlyRefs: [],
    estPeakContext: 0,
    runWhy: "",
    reviewWhy: "",
    prompt: "",
    runRole: role,
    reviewRole: role,
    reviewFresh: true,
  }));
  return {
    document: {
      title: "Preview",
      budget: DEFAULT_BUDGET,
      roles: [],
      threads,
      sourceMap: {
        sectionA: span,
        threads: threads.map(() => ({
          section: span,
          header: span,
          metadata: span,
          prompt: span,
          fields: {},
        })),
      },
    },
    analysis: {
      waves: waves.map((wave) => wave.map(id)),
      edges,
      criticalPath: [],
      maxParallelism: Math.max(0, ...waves.map((wave) => wave.length)),
      initialFrontier: waves[0]?.map(id) ?? [],
    },
  };
}

describe.each(["LR", "TB"] as const)("layoutPlan %s", (orientation) => {
  const flow = orientation === "LR" ? "x" : "y";
  const across = orientation === "LR" ? "y" : "x";
  const spanKey = orientation === "LR" ? "height" : "width";

  it("orders crossed dependencies by their neighbors and breaks ties by ID", () => {
    const graph = fixture(
      [
        [2, 1],
        [4, 3, 5],
      ],
      [
        [1, 4],
        [2, 3],
        [1, 5],
      ],
    );
    const view = layoutPlan(graph, orientation);
    expect(view.cards.map((card) => card.id)).toEqual(["T1", "T2", "T4", "T5", "T3"]);
    expect(view.lanes[1]![flow]).toBeGreaterThan(view.lanes[0]![flow]);
    expect(view.links.every((link) => !link.crossesWaves && link.path.includes("C"))).toBe(true);
    expect(layoutPlan(graph, orientation)).toEqual(view);
    expect(
      layoutPlan(
        fixture(
          [
            [1, 2],
            [5, 3, 4],
          ],
          [
            [1, 5],
            [1, 4],
            [2, 3],
          ],
        ),
        orientation,
      ),
    ).toEqual(view);
  });

  it("routes skipped waves on separate tracks outside intervening cards without changing the graph", () => {
    const graph = fixture(
      [[1, 2], [3], [4], [5]],
      [
        [1, 3],
        [3, 4],
        [4, 5],
        [1, 5],
        [2, 5],
      ],
    );
    const original = structuredClone(graph);
    const view = layoutPlan(graph, orientation);
    expect(graph).toEqual(original);
    expect(view.cards.map(({ wave }) => wave)).toEqual([0, 0, 1, 2, 3]);
    const long = view.links.filter((link) => link.crossesWaves);
    expect(long.map((link) => link.from)).toEqual(["T1", "T2"]);
    const tracks = long.map(({ path }) => {
      expect(path.match(/C/g)).toHaveLength(3);
      return Array.from(path.matchAll(/L(\d+) (\d+)/g), (match) =>
        Number(match[across === "x" ? 1 : 2]),
      );
    });
    for (const [index, wave] of [1, 2].entries()) {
      const card = view.cards.find((item) => item.wave === wave)!;
      expect(tracks[0]![index]).not.toBe(tracks[1]![index]);
      for (const track of tracks) {
        expect(track[index]! < card[across] || track[index]! > card[across] + card[spanKey]).toBe(
          true,
        );
      }
    }
  });

  it("keeps cycles, self-dependencies and dangling threads in a trailing blocked lane", () => {
    const graph = fixture(
      [[1]],
      [
        [2, 3],
        [3, 2],
        [4, 4],
        [99, 5],
        [1, 5],
      ],
      [2, 3, 4, 5],
    );
    const view = layoutPlan(graph, orientation);
    expect(view.lanes.map((lane) => lane.wave)).toEqual([0, null]);
    expect(
      view.cards
        .filter((card) => card.wave === null)
        .map((card) => card.id)
        .sort(),
    ).toEqual(["T2", "T3", "T4", "T5"]);
    expect(view.links).toHaveLength(4);
    expect(view.links.some((link) => link.from === "T99")).toBe(false);
    for (const card of view.cards) {
      expect(card.x + card.width).toBeLessThanOrEqual(view.bounds.width);
      expect(card.y + card.height).toBeLessThanOrEqual(view.bounds.height);
    }
    expect(
      layoutPlan(fixture([], [[1, 1]], [1]), orientation).lanes.map((lane) => lane.wave),
    ).toEqual([null]);
    expect(layoutPlan(fixture([], []), orientation)).toEqual({
      bounds: { width: 0, height: 0 },
      lanes: [],
      cards: [],
      links: [],
    });
  });

  it("tracks a dependency across scheduled waves into the blocked lane", () => {
    const graph = fixture(
      [[1], [2]],
      [
        [1, 2],
        [1, 3],
        [2, 3],
        [99, 3],
      ],
      [3],
    );
    const { cards, links } = layoutPlan(graph, orientation);
    const blocked = cards.find((card) => card.id === "T3")!;
    expect(blocked.wave).toBeNull();
    const incoming = links.filter((link) => link.to === blocked.id);
    expect(incoming.map(({ from, crossesWaves }) => [from, crossesWaves])).toEqual([
      ["T1", true],
      ["T2", false],
    ]);
    for (const { path } of incoming) {
      const endpoint = path.split(" ").slice(-2).map(Number);
      expect(endpoint[flow === "x" ? 0 : 1]).toBe(blocked[flow]);
      const port = endpoint[across === "x" ? 0 : 1]!;
      expect(port).toBeGreaterThan(blocked[across]);
      expect(port).toBeLessThan(blocked[across] + blocked[spanKey]);
    }
  });

  it("keeps a wide fan-out and fan-in crossing-free", () => {
    const middle = Array.from({ length: 15 }, (_, i) => 11 + i);
    const graph = fixture(
      [[1], middle, [26]],
      middle.flatMap((n): [number, number][] => [
        [1, n],
        [n, 26],
      ]),
    );
    const { links } = layoutPlan(graph, orientation);
    for (const fan of [links.filter((l) => l.from === "T1"), links.filter((l) => l.to === "T26")]) {
      expect(fan).toHaveLength(15);
      const curves = fan.map(({ path }) => path.match(/[\d.]+/g)!.map(Number));
      // With the same flow coordinates, ordered cubic control points imply
      // ordered curves for the entire gap, not just at the card boundaries.
      for (let i = 1; i < curves.length; i++) {
        const previous = curves[i - 1]!;
        const current = curves[i]!;
        for (let j = 0; j < 8; j += 2) {
          const x = j + (flow === "x" ? 0 : 1);
          const y = j + (flow === "x" ? 1 : 0);
          expect(current[x]).toBe(previous[x]);
          expect(current[y]).toBeGreaterThan(previous[y]!);
        }
      }
    }
  });

  it("preserves all routes and coordinates across 128 threads and 1,024 dependencies", () => {
    const waves = Array.from({ length: 8 }, (_, wave) =>
      Array.from({ length: 16 }, (_, n) => wave * 16 + n),
    );
    const pairs: [number, number][] = [];
    for (let n = 0; n < 112; n++) {
      for (let offset = 0; offset < 8; offset++) {
        const next = n - (n % 16) + 16 + ((n + offset) % 16);
        pairs.push([n, next]);
        if (n < 16) pairs.push([n, next + 96]);
      }
    }
    const graph = fixture(waves, pairs);
    const view = layoutPlan(graph, orientation);
    expect(view.cards).toHaveLength(128);
    expect(view.links).toHaveLength(1024);
    expect(view.links.filter((link) => link.crossesWaves)).toHaveLength(128);
    expect(layoutPlan(graph, orientation)).toEqual(view);
  });
});
