import {
  DEFAULT_BUDGET,
  ModelRoleId,
  PlanThreadId,
  ProviderInstanceId,
  type ExecutionPlanGraph,
  type ParseDiagnostic,
  type Pin,
  type ThreadNode,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ReadinessBar, type ReadinessState } from "./ReadinessBar";
import { RolePanel, type RolePanelProps } from "./RolePanel";

const run = ModelRoleId.make("worker_standard");
const review = ModelRoleId.make("reviewer_standard");
const instanceId = ProviderInstanceId.make("ohmypi");
const pin: Pin = [instanceId, "provider/large", "high"];
const thread: ThreadNode = {
  id: PlanThreadId.make("T1"),
  displayLabel: "T1",
  title: "First",
  kind: "micro",
  section: "B",
  dependsOn: [],
  ownedFiles: [],
  readOnlyRefs: [],
  estPeakContext: 100,
  runWhy: "Implement",
  reviewWhy: "Review",
  prompt: "First",
  declaredWave: null,
  runRole: run,
  reviewRole: review,
  reviewFresh: true,
};
const second = PlanThreadId.make("T2");
const third = PlanThreadId.make("T3");
const span = { start: 0, end: 1, line: 1 };
const source = { section: span, header: span, metadata: span, prompt: span, fields: {} };
const graph: ExecutionPlanGraph = {
  document: {
    title: "Example",
    budget: DEFAULT_BUDGET,
    roles: [{ role: run, pin }],
    threads: [
      { ...thread, runModel: pin },
      { ...thread, id: second, reviewModel: pin },
      { ...thread, id: third, reviewModel: pin, dependsOn: [second] },
    ],
    sourceMap: { sectionA: span, threads: [source, source, source] },
  },
  analysis: {
    edges: [{ from: second, to: third }],
    waves: [[thread.id, second], [third]],
    criticalPath: [second, third],
    maxParallelism: 2,
    initialFrontier: [thread.id, second],
  },
};
const warning: ParseDiagnostic = {
  severity: "warning",
  code: "summary",
  line: 4,
  column: 1,
  message: "Wave Map is out of date",
  fix: "Refresh",
};
const ready: ReadinessState = {
  parsePending: false,
  checkPending: false,
  stale: false,
  inspectorDirty: false,
  capabilityAvailable: true,
  connected: true,
  canOperate: true,
  diagnostics: [],
};

function panelProps() {
  return {
    graph,
    catalog: [
      {
        instanceId,
        model: pin[1],
        optionDescriptors: [
          {
            id: "thinking",
            label: "Thinking",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ],
        reviewEfforts: ["high"],
      },
      {
        instanceId,
        model: "provider/small",
        optionDescriptors: [],
        efforts: ["low", "medium"],
        reviewEfforts: ["medium"],
      },
    ],
    defaults: [{ role: review, pin }],
    canSaveDefaults: false,
    onMapRole: vi.fn(),
    onSaveDefaults: vi.fn(),
    onResetDefaults: vi.fn(),
  } satisfies RolePanelProps;
}

it("counts and preserves explicit pins independently for runs and reviews", async () => {
  const props = panelProps();
  await using screen = await render(<RolePanel {...props} />);
  const runs = screen.getByRole("region", { name: "Run roles" });
  const reviews = screen.getByRole("region", { name: "Review roles" });
  await expect.element(runs.getByText("2 affected · 1 pinned")).toBeVisible();
  await expect.element(reviews.getByText("1 affected · 2 pinned")).toBeVisible();
  await expect
    .element(screen.getByText(/Explicitly pinned threads keep their models/))
    .toBeVisible();
  await runs.getByRole("combobox", { name: /Effort/ }).click();
  await page.getByRole("option", { name: "low" }).click();
  expect(props.onMapRole).toHaveBeenCalledWith(run, [instanceId, pin[1], "low"]);
  await reviews.getByRole("combobox", { name: /Effort/ }).click();
  await expect.element(page.getByRole("option", { name: "high" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "low" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "high" }).click();
  await reviews.getByRole("combobox", { name: /Provider and model/ }).click();
  await page.getByRole("option", { name: /provider\/small/ }).click();
  expect(props.onMapRole).toHaveBeenLastCalledWith(review, [
    instanceId,
    "provider/small",
    "medium",
  ]);
  await runs.getByRole("button", { name: "Reset" }).click();
  expect(props.onMapRole).toHaveBeenLastCalledWith(run, null);
  expect(props.onSaveDefaults).not.toHaveBeenCalled();
  expect(props.onResetDefaults).not.toHaveBeenCalled();
});

it("maps an inherited role to the chosen provider and restores the default on reset", async () => {
  const props = panelProps();
  const other = ProviderInstanceId.make("other");
  const catalog = [
    ...props.catalog,
    { instanceId: other, model: pin[1], optionDescriptors: [], efforts: ["medium"] },
  ];
  const mapped: Pin = [other, pin[1], "medium"];
  const next = {
    ...graph,
    document: {
      ...graph.document,
      roles: [...graph.document.roles, { role: review, pin: mapped }],
    },
  };
  await using screen = await render(<RolePanel {...props} catalog={catalog} />);
  const reviews = screen.getByRole("region", { name: "Review roles" });
  const model = reviews.getByRole("combobox", { name: /Provider and model/ });
  const reset = reviews.getByRole("button", { name: "Reset" });
  await expect.element(reset).toBeDisabled();
  await model.click();
  await page.getByRole("option", { name: "other / provider/large" }).click();
  expect(props.onMapRole).toHaveBeenCalledWith(review, mapped);
  await screen.rerender(<RolePanel {...props} graph={next} catalog={catalog} />);
  await expect.element(model).toHaveTextContent("other / provider/large");
  await reset.click();
  expect(props.onMapRole).toHaveBeenLastCalledWith(review, null);
  await screen.rerender(<RolePanel {...props} catalog={catalog} />);
  await expect.element(model).toHaveTextContent("ohmypi / provider/large");
  await expect.element(reviews.getByRole("combobox", { name: /Effort/ })).toHaveTextContent("high");
  expect(props.onSaveDefaults).not.toHaveBeenCalled();
});

it("counts a shared role once per thread and ignores pinned reviews when choosing run effort", async () => {
  const props = panelProps();
  const sharedGraph = (reviewPinned: boolean): ExecutionPlanGraph => ({
    ...graph,
    document: {
      ...graph.document,
      threads: graph.document.threads.map((node) => ({
        ...node,
        reviewRole: run,
        ...(reviewPinned ? { reviewModel: pin } : {}),
      })),
    },
  });
  await using screen = await render(<RolePanel {...props} graph={sharedGraph(false)} />);
  const runs = screen.getByRole("region", { name: "Run roles" });
  const reviews = screen.getByRole("region", { name: "Review roles" });
  await expect.element(runs.getByText("3 affected · 0 pinned")).toBeVisible();
  await expect.element(reviews.getByText("3 affected · 0 pinned")).toBeVisible();
  await runs.getByRole("combobox", { name: /Effort/ }).click();
  await expect.element(page.getByRole("option", { name: "low" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "high" }).click();
  await screen.rerender(<RolePanel {...props} graph={sharedGraph(true)} />);
  await expect.element(runs.getByText("2 affected · 1 pinned")).toBeVisible();
  await reviews.getByRole("combobox", { name: /Effort/ }).click();
  await expect.element(page.getByRole("option", { name: "high" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "low" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "high" }).click();
  await runs.getByRole("combobox", { name: /Effort/ }).click();
  await page.getByRole("option", { name: "low" }).click();
  expect(props.onMapRole).toHaveBeenCalledWith(run, [instanceId, pin[1], "low"]);
});

it("requires explicit authorized workspace writes and preserves inherited defaults on save", async () => {
  const props = panelProps();
  await using screen = await render(<RolePanel {...props} />);
  const save = screen.getByRole("button", { name: "Save workspace defaults" });
  const reset = screen.getByRole("button", { name: "Reset workspace defaults" });
  await expect.element(save).toBeDisabled();
  await expect.element(reset).toBeDisabled();
  await screen.rerender(<RolePanel {...props} canSaveDefaults />);
  await save.click();
  expect(props.onSaveDefaults).toHaveBeenCalledWith([
    { role: review, pin },
    { role: run, pin },
  ]);
  await reset.click();
  expect(props.onResetDefaults).toHaveBeenCalledOnce();
  expect(props.onMapRole).not.toHaveBeenCalled();
});

it("does not save an override after its last thread is removed", async () => {
  const props = panelProps();
  const unused = ModelRoleId.make("integrator");
  const defaults = [{ role: unused, pin }];
  const override = { role: unused, pin: [instanceId, pin[1], "low"] } as const;
  const unusedOnly = { ...graph, document: { ...graph.document, roles: [override] } };
  await using screen = await render(
    <RolePanel {...props} canSaveDefaults graph={unusedOnly} defaults={defaults} />,
  );
  const save = screen.getByRole("button", { name: "Save workspace defaults" });
  await expect.element(save).toBeDisabled();
  const mixed = {
    ...graph,
    document: { ...graph.document, roles: [override, ...graph.document.roles] },
  };
  await screen.rerender(<RolePanel {...props} canSaveDefaults graph={mixed} defaults={defaults} />);
  await save.click();
  expect(props.onSaveDefaults).toHaveBeenCalledWith([...defaults, { role: run, pin }]);
});

it("blocks Prepare for each independent blocker but permits a checked plan with warnings", async () => {
  const props = {
    graph,
    onJumpToDiagnostic: vi.fn(),
    onRefreshSummary: vi.fn(),
    onPrepare: vi.fn(),
  };
  await using screen = await render(<ReadinessBar {...props} graph={null} readiness={ready} />);
  const prepare = screen.getByRole("button", { name: "Prepare plan" });
  await expect.element(prepare).toBeDisabled();
  const blockers: Partial<ReadinessState>[] = [
    { parsePending: true },
    { checkPending: true },
    { stale: true },
    { diagnostics: [{ ...warning, severity: "error", code: "cycle" }] },
    { inspectorDirty: true },
    { capabilityAvailable: false },
    { connected: false },
    { canOperate: false },
  ];
  for (const blocker of blockers) {
    await screen.rerender(<ReadinessBar {...props} readiness={ready} />);
    await expect.element(prepare).toBeEnabled();
    await screen.rerender(<ReadinessBar {...props} readiness={{ ...ready, ...blocker }} />);
    await expect.element(prepare).toBeDisabled();
  }
  await expect
    .element(screen.getByRole("button", { name: "Refresh Wave Map" }))
    .not.toBeInTheDocument();
  await screen.rerender(
    <ReadinessBar {...props} readiness={{ ...ready, diagnostics: [warning] }} />,
  );
  await screen.getByRole("button", { name: "Refresh Wave Map" }).click();
  expect(props.onRefreshSummary).toHaveBeenCalledOnce();
  await prepare.click();
  expect(props.onPrepare).toHaveBeenCalledOnce();
});

it("jumps to a selected thread error or a single source warning", async () => {
  const onJumpToDiagnostic = vi.fn();
  const error: ParseDiagnostic = {
    ...warning,
    severity: "error",
    code: "role",
    message: "Unknown role",
    threadId: third,
    line: 24,
  };
  const diagnostics = [{ ...error, threadId: second, line: 12 }, warning, error];
  await using screen = await render(
    <ReadinessBar
      graph={graph}
      readiness={{ ...ready, diagnostics }}
      onJumpToDiagnostic={onJumpToDiagnostic}
      onRefreshSummary={vi.fn()}
      onPrepare={vi.fn()}
    />,
  );
  await screen.getByRole("button", { name: "Errors: 2" }).click();
  await expect.element(screen.getByText("Threads: 3")).toBeVisible();
  await expect.element(screen.getByText("Waves: 2")).toBeVisible();
  await expect.element(screen.getByText("Critical path: 2")).toBeVisible();
  await expect.element(screen.getByText("Max parallelism: 2")).toBeVisible();
  await screen.getByRole("button", { name: /Line 24 T3/ }).click();
  expect(onJumpToDiagnostic).toHaveBeenCalledWith(error);
  await screen.getByRole("button", { name: "Warnings: 1" }).click();
  expect(onJumpToDiagnostic).toHaveBeenLastCalledWith(warning);
});
