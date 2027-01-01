import {
  BUILTIN_MODEL_ROLES,
  DEFAULT_BUDGET,
  PlanThreadId,
  ProviderInstanceId,
  type ExecutionPlanGraph,
  type ThreadNode,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { layoutPlan } from "./layout";
import { PlanCanvas, type PlanCanvasProps } from "./PlanCanvas";
import type { GraphViewModel, Orientation, PlanPreview } from "./types";

const [runRole, , , reviewRole] = BUILTIN_MODEL_ROLES;
const provider = ProviderInstanceId.make("codex");
const span = { start: 0, end: 0, line: 1 };
const source = { section: span, header: span, metadata: span, prompt: span, fields: {} };
const titles = [
  "Define contracts",
  "Parse the plan",
  "Layout dependencies",
  "Integrate preview",
  "Verify execution",
  "Check file ownership",
  "Resolve overlaps",
];
const kinds = ["contract", "micro", "micro", "merge", "gate", "micro", "micro"] as const;
const threads: ThreadNode[] = kinds.map((kind, i) => ({
  id: PlanThreadId.make(`T${i}`),
  title: titles[i]!,
  displayLabel: `T${i}`,
  kind,
  section: "B",
  declaredWave: i < 5 ? i : null,
  dependsOn: i === 0 ? [] : [PlanThreadId.make(`T${i === 5 ? 6 : i - 1}`)],
  ownedFiles: ["src/plan.ts"],
  readOnlyRefs: [],
  estPeakContext: 150000,
  runWhy: "",
  reviewWhy: "",
  prompt: "",
  runRole,
  reviewRole,
  reviewFresh: true,
  ...(i === 2 ? { runModel: [provider, "layout-v2", "high"] as const } : {}),
}));
const edges = threads.flatMap(({ id, dependsOn }) => dependsOn.map((from) => ({ from, to: id })));
const graph: ExecutionPlanGraph = {
  document: {
    title: "Preview",
    budget: DEFAULT_BUDGET,
    roles: [
      { role: runRole, pin: [provider, "worker-v1", "low"] },
      { role: reviewRole, pin: [provider, "review-v3", "medium"] },
    ],
    threads,
    sourceMap: { sectionA: span, threads: threads.map(() => source) },
  },
  analysis: {
    edges,
    waves: threads.slice(0, 5).map(({ id }) => [id]),
    criticalPath: [],
    maxParallelism: 1,
    initialFrontier: [threads[0]!.id],
  },
};
const layout: GraphViewModel = {
  bounds: { width: 1420, height: 324 },
  lanes: threads
    .slice(0, 6)
    .map(({ declaredWave: wave }, i) => ({ wave, x: i * 240, y: 0, width: 220, height: 324 })),
  cards: threads.map(({ id, declaredWave: wave }, i) => ({
    id,
    wave,
    x: (wave ?? 5) * 240 + 8,
    y: i === 6 ? 184 : 32,
    width: 204,
    height: 132,
  })),
  links: edges.map((edge, i) => ({
    ...edge,
    path: i < 4 ? `M ${i * 240 + 212} 98 h 36` : i === 4 ? "M 1280 184 v -20" : "M 1330 164 v 20",
    crossesWaves: i < 4,
  })),
};
const preview: PlanPreview = {
  graph,
  layout,
  ready: false,
  assignments: {
    [threads[2]!.id]: {
      run: null,
      review: {
        role: reviewRole,
        selection: { instanceId: provider, model: "review-v4" },
        source: "workspace",
        freshContext: true,
        effort: "medium",
      },
    },
  },
  diagnostics: [
    {
      code: "conflict",
      severity: "error",
      threadId: threads[5]!.id,
      relatedIds: [threads[6]!.id],
      line: 1,
      column: 1,
      message: "Shared file",
      fix: "Assign one owner",
    },
  ],
};

function Canvas({
  graph: currentGraph = graph,
  viewModel = preview,
}: Partial<Pick<PlanCanvasProps, "graph" | "viewModel">>) {
  const [selectedId, onSelect] = useState<PlanThreadId | null>(null);
  const [orientation, onOrientationChange] = useState<Orientation>("LR");
  return (
    <PlanCanvas
      graph={currentGraph}
      {...{ viewModel, selectedId, onSelect, orientation, onOrientationChange }}
    />
  );
}

async function viewport(width = 1440, height = 720) {
  const { innerWidth, innerHeight } = window;
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

it("keeps focus when a worker layout moves a card to another wave", async () => {
  await using _size = await viewport();
  await using screen = await render(<Canvas />);
  const card = screen.getByRole("button", { name: /T2/ });
  await card.click();
  await expect.element(card).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(card).toHaveAttribute("aria-pressed", "false");
  await userEvent.keyboard("{Enter}");
  await expect.element(card).toHaveAttribute("aria-pressed", "true");
  const updated = {
    ...graph,
    analysis: {
      ...graph.analysis,
      waves: [[threads[0]!.id, threads[1]!.id], [threads[2]!.id]],
      edges: [{ from: threads[1]!.id, to: threads[2]!.id }],
    },
  };
  await screen.rerender(<Canvas graph={updated} viewModel={layoutPlan(updated, "LR")} />);
  await expect.element(card).toHaveFocus();
  await expect.element(card).toHaveAttribute("aria-pressed", "true");
});

it("keeps skipped-wave tracks clear of vertical lane headings", async () => {
  await using _size = await viewport();
  const [a, b, c, d, e] = threads.map(({ id }) => id);
  const updated = {
    ...graph,
    analysis: {
      ...graph.analysis,
      waves: [[a!, b!], [c!], [d!, e!]],
      edges: [
        { from: a!, to: d! },
        { from: b!, to: c! },
        { from: c!, to: d! },
        { from: c!, to: e! },
      ],
    },
  };
  await using screen = await render(
    <Canvas graph={updated} viewModel={layoutPlan(updated, "TB")} />,
  );
  await screen.getByRole("button", { name: "Top to bottom" }).click();
  const heading = screen.getByRole("heading", { name: "Wave 1" });
  const label = document.createRange();
  label.selectNodeContents(heading.element());
  const path = screen.container.querySelector("path[marker-end][stroke-dasharray]")!;
  expect(path.getBoundingClientRect().left).toBeGreaterThan(label.getBoundingClientRect().right);
});

it("shows model pins, file conflicts, blocked threads and directed wave crossings", async () => {
  await using _size = await viewport();
  await using screen = await render(<Canvas />);
  const layout = screen.getByRole("button", { name: /T2/ });
  for (const label of [
    "Micro",
    "Layout dependencies",
    "1 file",
    `${(150000).toLocaleString()} tokens`,
    "Run",
    "layout-v2",
    "high",
    "Review",
    "review-v4",
    "medium",
  ]) {
    await expect.element(layout.getByText(label, { exact: true })).toBeVisible();
  }
  await expect.element(layout.getByRole("img", { name: "Explicit pin" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Wave 0" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Blocked" })).toBeVisible();
  expect(screen.getByRole("img", { name: "File conflict" }).elements()).toHaveLength(2);
  const arrows = screen.container.querySelectorAll("path[marker-end]");
  expect(arrows[0]?.getAttribute("d")).toBe(preview.layout.links[0]!.path);
  expect(arrows[0]?.getAttribute("marker-end")).not.toBe(arrows[4]?.getAttribute("marker-end"));
  expect(arrows[0]?.hasAttribute("stroke-dasharray")).toBe(true);
  await expect
    .element(screen.getByRole("button", { name: /T0/ }).getByText("worker-v1"))
    .toBeVisible();
});

it("traces both chains, dims unrelated edges and terminates on blocked cycles", async () => {
  await using _size = await viewport();
  await using screen = await render(<Canvas />);
  await screen.getByRole("button", { name: /T2/ }).hover();
  const states = (selector: string) =>
    Array.from(screen.container.querySelectorAll(selector), (node) =>
      node.getAttribute("data-highlight"),
    );
  expect(states("button[data-thread-id]")).toEqual([
    "upstream",
    "upstream",
    "active",
    "downstream",
    "downstream",
    "dimmed",
    "dimmed",
  ]);
  expect(states("path[marker-end]")).toEqual([
    "transitive",
    "direct",
    "direct",
    "transitive",
    "dimmed",
    "dimmed",
  ]);
  await screen.getByRole("button", { name: /T5/ }).hover();
  expect(states("path[marker-end]").slice(-2)).toEqual(["direct", "direct"]);
});

it("keeps the selection highlighted when a hovered blocked lane disappears", async () => {
  await using _size = await viewport();
  await using screen = await render(<Canvas />);
  const selected = screen.getByRole("button", { name: /T2/ });
  await selected.click();
  await screen.getByRole("button", { name: /T5/ }).hover();
  await expect.element(selected).toHaveAttribute("data-highlight", "dimmed");
  const scheduled = threads.slice(0, 5);
  const { document, analysis } = graph;
  await screen.rerender(
    <Canvas
      graph={{
        document: {
          ...document,
          threads: scheduled,
          sourceMap: { sectionA: span, threads: scheduled.map(() => source) },
        },
        analysis: { ...analysis, edges: edges.slice(0, 4) },
      }}
      viewModel={{ ...layout, cards: layout.cards.slice(0, 5), links: layout.links.slice(0, 4) }}
    />,
  );
  await expect.element(screen.getByRole("heading", { name: "Blocked" })).not.toBeInTheDocument();
  await expect.element(selected).toHaveAttribute("data-highlight", "active");
  await expect.element(selected.getByText("review-v3")).toBeVisible();

  await screen.getByRole("button", { name: "Zoom out" }).hover();
  await screen.rerender(<Canvas />);
  await expect.element(screen.getByRole("button", { name: /T5/ })).toBeVisible();
  await expect.element(selected).toHaveAttribute("data-highlight", "active");
});

it("selects via keyboard and restores focus on Escape after tabbing away", async () => {
  await using _size = await viewport();
  await using screen = await render(<Canvas />);
  const first = screen.getByRole("button", { name: /T0/ });
  const second = screen.getByRole("button", { name: /T1/ });
  (first.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(second).toHaveFocus();
  await expect.element(first).toHaveAttribute("data-highlight", "upstream");
  await userEvent.keyboard("{Enter}{Tab}");
  await expect.element(second).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(second).toHaveFocus();
  await expect.element(second).toHaveAttribute("aria-pressed", "false");
  await expect.element(first).toHaveAttribute("data-highlight", "idle");
});

it("switches direction, fits the canvas and resets the scale", async () => {
  await using _size = await viewport(800, 600);
  await using screen = await render(<Canvas />);
  const vertical = screen.getByRole("button", { name: "Top to bottom" });
  await vertical.click();
  await expect.element(vertical).toHaveAttribute("aria-pressed", "true");
  await screen.getByRole("button", { name: "Zoom in" }).click();
  await expect.element(screen.getByText("125%")).toBeVisible();
  await screen.getByRole("button", { name: "Zoom out" }).click();
  await expect.element(screen.getByText("100%")).toBeVisible();
  await screen.getByRole("button", { name: "Fit" }).click();
  const last = screen.getByRole("button", { name: /T6/ });
  expect(last.element().getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  await screen.getByRole("button", { name: "Reset" }).click();
  await expect.element(screen.getByText("100%")).toBeVisible();
});

it("reflows at 640px into ordered cards without horizontal scrolling", async () => {
  await using _size = await viewport();
  await using screen = await render(<Canvas />);
  await page.viewport(640, 800);
  await expect.element(screen.getByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
  await page.viewport(390, 844);
  const cards = screen.getByRole("listitem").elements();
  expect(cards.map((card) => card.querySelector("button")?.dataset.threadId)).toEqual(
    threads.map(({ id }) => id),
  );
  expect(cards.every((card) => card.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
  await page.viewport(641, 844);
  await expect.element(screen.getByRole("button", { name: "Zoom in" })).toBeVisible();
});
