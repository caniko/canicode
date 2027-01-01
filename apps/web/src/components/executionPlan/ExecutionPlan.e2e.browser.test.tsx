import "~/index.css";
import {
  BUILTIN_MODEL_ROLES,
  DEFAULT_BUDGET,
  EnvironmentId,
  type ExecutionPlansPrepareInput,
  PlanId,
  PreparedPlan,
  ProjectId,
  ProviderInstanceId,
  type RoutingContext,
  ThreadId,
} from "@t3tools/contracts";
import { compileExecutionPlan, parsePlanDocument } from "@t3tools/shared/executionPlan";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Effect, Option, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { Route } from "../../routes/_chat.execution-plans";
import { ProposedPlanCard } from "../chat/ProposedPlanCard";
import { consumePlanImport } from "./planImport";

const scope = { environmentId: EnvironmentId.make("linked"), projectId: ProjectId.make("app") };
const threadRef = { environmentId: scope.environmentId, threadId: ThreadId.make("proposal") };
const instanceId = ProviderInstanceId.make("ohmypi");
const model = "openai-codex/gpt-6.3-astra";
const routing: RoutingContext = {
  rolesRevision: 7,
  policySnapshot: "active",
  policyRequired: true,
  projectDefault: { instanceId, model },
  defaults: BUILTIN_MODEL_ROLES.filter((role) => role !== "integrator").map((role) => ({
    role,
    pin: [
      instanceId,
      model,
      ["contract_architect", "worker_complex", "reviewer_adversarial"].includes(role)
        ? "xhigh"
        : "high",
    ],
  })),
  catalog: [
    {
      instanceId,
      model,
      optionId: "thinking",
      efforts: ["high", "xhigh"],
      reviewEfforts: ["high", "xhigh"],
      optionDescriptors: [
        {
          id: "thinking",
          type: "select",
          role: "reasoning",
          label: "Thinking",
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ],
    },
  ],
};
const planningPrompt = {
  roles: BUILTIN_MODEL_ROLES,
  budget: DEFAULT_BUDGET,
  reviewPolicy: {
    freshContext: true,
    inputs: ["acceptance", "ownedDiff", "testOutput"],
    maxPasses: 1,
    maxFixCycles: 2,
  },
  handoffMaxWords: 250,
} as const;

const shared = "packages/shared/src/executionPlan";
const server = "apps/server/src";
const web = "apps/web/src/components/executionPlan";
const allowed = Atom.make(true);
const activeRouting = vi.fn(() => routing);
const openDraft = vi.fn(async (_scope: typeof scope, _options: { prompt: string }) => ({
  environmentId: scope.environmentId,
  threadId: ThreadId.make("planning-draft"),
}));
const contextFor = (routing: RoutingContext) =>
  Atom.make(AsyncResult.success({ environmentId: scope.environmentId, routing, planningPrompt }));
const readContext = vi.fn(() => contextFor(routing));
const configs = new Map<EnvironmentId, { executionPlansV1?: boolean }>();
const snapshots = new Map<PlanId, string>();
const snapshotJson = Schema.fromJsonString(PreparedPlan);
const decodeSnapshot = Schema.decodeSync(snapshotJson);
const encodeSnapshot = Schema.encodeSync(snapshotJson);
const snapshotQuery = vi.fn(
  ({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { projectId: ProjectId; planId: PlanId };
  }) => {
    expect({ environmentId, projectId: input.projectId }).toEqual(scope);
    const saved = snapshots.get(input.planId);
    return Atom.make(
      AsyncResult.success({
        plan: saved ? decodeSnapshot(saved) : null,
      }),
    );
  },
);
const snapshotsQuery = vi.fn(() => Atom.make(AsyncResult.success({ plans: [], nextCursor: null })));
function resolve(source: string) {
  const routing = activeRouting();
  return compileExecutionPlan(parsePlanDocument(source, routing), {
    ...scope,
    rolesRevision: routing.rolesRevision,
    policySnapshot: routing.policySnapshot,
  });
}
const check = vi.fn((_: unknown, { input }: { input: { source: string } }) => {
  const routing = activeRouting();
  const graph = parsePlanDocument(input.source, routing);
  const bindings = Array.from(graph.routes, ([threadId, { run, review }]) => ({
    threadId,
    run,
    review,
  }));
  return Effect.succeed({
    graph,
    bindings,
    diagnostics: graph.diagnostics,
    rolesRevision: routing.rolesRevision,
    policySnapshot: routing.policySnapshot,
  });
});
const prepare = vi.fn(
  (
    _: unknown,
    { environmentId, input }: { environmentId: EnvironmentId; input: ExecutionPlansPrepareInput },
  ) => {
    expect({ environmentId, projectId: input.projectId }).toEqual(scope);
    const result = resolve(input.source);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const plan = {
      planId: PlanId.make("frozen"),
      source: input.source,
      compiled: result.compiled,
      createdAt: "2026-01-02T00:00:00Z",
    };
    snapshots.set(plan.planId, encodeSnapshot(plan));
    return Effect.succeed({ plan, diagnostics: [] });
  },
);

vi.mock("~/state/entities", async (original) => ({
  ...(await original<object>()),
  readThreadShell: () => ({ ...scope, id: threadRef.threadId }),
  useProjects: () => [{ id: scope.projectId, environmentId: scope.environmentId, title: "App" }],
  useServerConfigs: () => configs,
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
  usePreparedConnection: () => Option.some({}),
}));
vi.mock("~/hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => openDraft }));
vi.mock("./planRuntime", () => ({
  check: {
    permissionAtom: () => allowed,
    run: (...args: Parameters<typeof check>) => check(...args),
  },
  prepare: {
    permissionAtom: () => allowed,
    run: (...args: Parameters<typeof prepare>) => prepare(...args),
  },
  setDefaults: { permissionAtom: () => allowed },
  remove: { permissionAtom: () => allowed },
  contextQuery: () => readContext(),
  snapshotQuery: (...args: Parameters<typeof snapshotQuery>) => snapshotQuery(...args),
  snapshotsQuery: () => snapshotsQuery(),
}));

function setup(capable = true, policy = routing) {
  vi.clearAllMocks();
  activeRouting.mockReturnValue(policy);
  readContext.mockReturnValue(contextFor(policy));
  snapshots.clear();
  configs.set(scope.environmentId, capable ? { executionPlansV1: true } : {});
}
function app(path = "/") {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const home = createRoute({
    getParentRoute: () => chat,
    path: "/",
    component: () => (
      <ProposedPlanCard
        planMarkdown={golden}
        environmentId={scope.environmentId}
        threadRef={threadRef}
        cwd="/project"
        workspaceRoot="/project"
      />
    ),
  });
  const preview = createRoute({
    getParentRoute: () => chat,
    path: "/execution-plans",
    component: Route.options.component!,
    validateSearch: Route.options.validateSearch!,
  });
  const history = createMemoryHistory({ initialEntries: [path] });
  return createRouter({
    routeTree: root.addChildren([chat.addChildren([home, preview])]),
    history,
  });
}
const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
const editor = page.getByRole("textbox", { name: "Plan Markdown" });
const url = "/execution-plans?env=linked&project=app";

it("round-trips the 26-thread Phase 1 plan with its nested joins and direct cross-wave edges", () => {
  const graph = parsePlanDocument(golden, routing);
  expect(graph.diagnostics).toEqual([]);
  expect(graph.analysis.waves).toEqual([
    ["T0"],
    ["T1", "T2", "T3", "T5", "T8", "T11", "T12"],
    ["T4", "T6", "T7", "T14", "T16", "T17"],
    ["T18", "SI1"],
    ["SI2"],
    ["T9", "T13", "T15", "T19"],
    ["T10", "SI4"],
    ["SI3", "SI5"],
    ["FINAL"],
  ]);
  expect(graph.analysis.edges).toHaveLength(59);
  expect(graph.analysis.maxParallelism).toBe(9);
  expect(graph.analysis.criticalPath).toHaveLength(9);
  expect(graph.analysis.edges).toContainEqual({ from: "SI2", to: "T10" });
  expect(graph.document.threads[0]?.readOnlyRefs).toHaveLength(4);
  for (const thread of graph.document.threads) {
    const route = graph.routes.get(thread.id);
    expect(route?.run.effort).toBe(thread.runHint?.effort);
    expect(route?.review.effort).toBe(thread.reviewHint?.effort);
    expect(thread.estPeakContext).toBeLessThanOrEqual(145_000);
  }
  expect(graph.analysis.edges).toContainEqual({ from: "T0", to: "T6" });
  expect(graph.document.threads.at(-1)).toMatchObject({
    reviewFresh: true,
    dependsOn: ["SI2", "SI3", "SI5"],
    reviewRole: "reviewer_adversarial",
    ownedFiles: [
      `${server}/ws.executionPlans.test.ts`,
      `${web}/ExecutionPlan.e2e.browser.test.tsx`,
    ],
  });
});

it("seeds only the planning draft with the generated Section A–E prompt", async () => {
  const restricted: RoutingContext = {
    ...routing,
    catalog: routing.catalog.map((entry) => ({ ...entry, reviewEfforts: ["high"] })),
    defaults: routing.defaults.map(({ role, pin }) => ({
      role,
      pin: role === "reviewer_standard" ? ([instanceId, model, "xhigh"] as const) : pin,
    })),
  };
  setup(true, restricted);
  await using screen = await render(<RouterProvider router={app(url)} />);
  await screen.getByText("Planning prompt generator").click();
  await screen.getByRole("textbox", { name: /Goal/ }).fill("Plan {{repoContext}} once");
  await button("Regenerate").click();
  const prompt = (
    screen.getByRole("textbox", { name: "Planning prompt" }).element() as HTMLTextAreaElement
  ).value;
  expect(prompt).toContain("Plan {{repoContext}} once");
  expect(prompt).toContain(`"review":[${JSON.stringify([instanceId, model, "high"])}]`);
  const example = prompt.split("\nExample:\n")[1]!;
  const graph = parsePlanDocument(example, restricted);
  expect(graph.diagnostics).toContainEqual(
    expect.objectContaining({ field: "reviewModel", message: expect.stringContaining("xhigh") }),
  );
  for (const section of "ABCDE") expect(prompt).toContain(`## Section ${section}`);
  for (const [key, value] of Object.entries(DEFAULT_BUDGET))
    expect(prompt).toContain(`${key} ${value}`);
  await button("Open planning draft").click();
  expect(openDraft).toHaveBeenCalledExactlyOnceWith(scope, { prompt });
  expect(check).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});

it("corrects ownership and reopens the frozen plan without remapping Astra Extra", async () => {
  setup();
  const { innerWidth, innerHeight } = window;
  await using _size = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1440, 960);
  const router = app();
  const visits: string[] = [];
  const unsubscribe = router.history.subscribe(({ location }) => visits.push(location.href));
  using _subscription = { [Symbol.dispose]: unsubscribe };
  {
    await using screen = await render(<RouterProvider router={router} />);
    await button("Plan actions").click();
    await page.getByRole("menuitem", { name: "Preview execution plan" }).click();
    await expect.element(editor).toHaveValue(golden);
    await vi.waitFor(() => expect(router.history.location.href).toBe(url));
    const imported = visits.find((href) => href.includes("importToken="));
    expect.assert(imported);
    const token = new URL(imported, location.origin).searchParams.get("importToken");
    expect.assert(token);
    expect(consumePlanImport(token, scope)).toBeNull();
    await expect.element(button("Prepare plan")).toBeEnabled();
    const compiler = button(/T6.*Plan Document Orchestrator/);
    await compiler.hover();
    await expect
      .element(button(/T0.*Shared Contracts/))
      .toHaveAttribute("data-highlight", "upstream");
    await expect
      .element(button(/SI2.*Shared Compiler Exports/))
      .toHaveAttribute("data-highlight", "downstream");
    expect(
      screen.container.querySelector('path[marker-end][stroke-dasharray][data-highlight="direct"]'),
    ).not.toBeNull();
    const scanner = button(/T1\b.*Native Section/);
    await editor.fill(golden.replace(`${shared}/grammar.ts`, `${shared}/dag.ts`));
    await expect.element(scanner.getByRole("img", { name: "File conflict" })).toBeVisible();
    await expect.element(button("Prepare plan")).toBeDisabled();
    await scanner.click();
    const files = page.getByRole("textbox", { name: "Owned files" });
    await files.fill(`${shared}/grammar.ts\n${shared}/scan.ts\n${shared}/scan.test.ts`);
    await button("Apply changes").click();
    await expect
      .element(scanner.getByRole("img", { name: "File conflict" }))
      .not.toBeInTheDocument();
    await expect.element(button("Prepare plan")).toBeEnabled();
    await editor.fill(golden);
    await screen.getByText("Model roles", { exact: true }).click();
    const effort = screen
      .getByRole("group", { name: "reviewer_adversarial" })
      .getByRole("combobox", { name: /Effort/ });
    await expect.element(effort).toHaveTextContent("xhigh");
    await expect.element(button("Prepare plan")).toBeEnabled();
    await expect.element(editor).toHaveValue(golden);
    await button("Prepare plan").click();
    const dialog = page.getByRole("dialog", { name: "Prepare plan?" });
    await expect.element(dialog).toBeVisible();
    expect(prepare).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Prepare plan" }).click();
    await expect.element(page.getByText("Read-only snapshot")).toBeVisible();
    expect(prepare).toHaveBeenCalledOnce();
    const sent = prepare.mock.calls[0]![1].input;
    expect(sent).toMatchObject({
      source: golden,
      expectedRolesRevision: 7,
      expectedPolicySnapshot: "active",
      requestId: expect.any(String),
    });
    expect(sent.expectedBindings).toHaveLength(26);
    expect(sent.expectedBindings.find((b) => b.threadId === "FINAL")?.review).toMatchObject({
      role: "reviewer_adversarial",
      effort: "xhigh",
      freshContext: true,
      selection: { instanceId, model, options: [{ id: "thinking", value: "xhigh" }] },
    });
    expect(openDraft).not.toHaveBeenCalled();
    expect(router.history.location.href).toBe(`${url}&prepared=frozen`);
    expect(token).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    for (const href of visits) {
      const location = new URL(href, window.location.origin);
      const params = Object.fromEntries(location.searchParams);
      expect(location.pathname).toBe("/execution-plans");
      expect(location.hash).toBe("");
      expect(params).toEqual({
        env: scope.environmentId,
        project: scope.projectId,
        ...(params.importToken ? { importToken: token } : {}),
        ...(params.prepared ? { prepared: "frozen" } : {}),
      });
    }
  }
  snapshotQuery.mockClear();
  await using reloaded = await render(
    <RouterProvider router={app(router.history.location.href)} />,
  );
  await expect.element(reloaded.getByText("Read-only snapshot")).toBeVisible();
  await expect.element(reloaded.getByText(/^FINAL · Run: .*Review: .*\(xhigh\)$/)).toBeVisible();
  await button("Clone to draft").click();
  await expect.element(editor).toHaveValue(prepare.mock.calls[0]![1].input.source);
  await expect.element(reloaded.getByText("Read-only snapshot")).not.toBeInTheDocument();
  expect(snapshotQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: scope.environmentId,
      input: { projectId: scope.projectId, planId: "frozen" },
    }),
  );
  expect(prepare).toHaveBeenCalledOnce();
});

it("blocks the imported gate until an explicit reviewer remap satisfies the active policy", async () => {
  setup(true, {
    ...routing,
    catalog: routing.catalog.map((entry) => ({ ...entry, reviewEfforts: ["high"] })),
  });
  const router = app();
  await using screen = await render(<RouterProvider router={router} />);
  await button("Plan actions").click();
  await page.getByRole("menuitem", { name: "Preview execution plan" }).click();
  await expect.element(editor).toHaveValue(golden);
  await vi.waitFor(() => expect(router.history.location.href).toBe(url));
  await expect.element(button(/FINAL.*Full-System Integration/)).toBeVisible();
  await screen.getByText("Model roles", { exact: true }).click();
  const role = screen.getByRole("group", { name: "reviewer_adversarial" });
  const effort = role.getByRole("combobox", { name: /Effort/ });
  await expect.element(effort).toHaveTextContent("xhigh");
  await expect.element(button("Prepare plan")).toBeDisabled();
  expect(prepare).not.toHaveBeenCalled();
  await effort.click();
  await page.getByRole("option", { name: "high", exact: true }).click();
  await expect.element(button("Prepare plan")).toBeEnabled();
  await button("Prepare plan").click();
  const dialog = page.getByRole("dialog", { name: "Prepare plan?" });
  await expect.element(dialog).toBeVisible();
  expect(prepare).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Prepare plan" }).click();
  await expect.element(page.getByText("Read-only snapshot")).toBeVisible();
  expect(prepare).toHaveBeenCalledOnce();
  const { input } = prepare.mock.calls[0]![1];
  expect(input.expectedBindings).toHaveLength(26);
  expect(input.expectedBindings.find((b) => b.threadId === "FINAL")?.review).toMatchObject({
    role: "reviewer_adversarial",
    freshContext: true,
    effort: "high",
    selection: { instanceId, model, options: [{ id: "thinking", value: "high" }] },
  });
  expect(input.source).not.toBe(golden);
  expect(openDraft).not.toHaveBeenCalled();
});

it("keeps the proposal on its owner and renders locally when executionPlansV1 is missing", async () => {
  setup(false);
  const router = app();
  await using screen = await render(<RouterProvider router={router} />);
  await button("Plan actions").click();
  await page.getByRole("menuitem", { name: "Preview execution plan" }).click();
  await expect.element(screen.getByText(/Local preview only/)).toBeVisible();
  await expect.element(editor).toHaveValue(golden);
  await expect.element(button(/FINAL.*Full-System Integration/)).toBeVisible();
  expect(router.history.location.href).toBe(url);
  await expect.element(button("Prepare plan")).toBeDisabled();
  for (const call of [readContext, check, prepare, snapshotsQuery, snapshotQuery, openDraft])
    expect(call).not.toHaveBeenCalled();
});

// Verbatim Section A–E source, independent of the prompt generator and scanner.
const golden = `#### Section A: Execution Wave Map & Context Budget

| Thread ID | Wave / Depends On | Owned Files (Count) | Est. Peak Context | Run Model | Review Model |
|---|---|---|---|---|---|
| Thread 0 | Wave 0 / None | 4 | ~85K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Thread 1 | Wave 1 / Thread 0 | 3 | ~105K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Thread 2 | Wave 1 / Thread 0 | 2 | ~95K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Thread 3 | Wave 1 / Thread 0 | 2 | ~95K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Thread 5 | Wave 1 / Thread 0 | 2 | ~105K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Thread 8 | Wave 1 / Thread 0 | 3 | ~100K | \`astra-6.3 high\` | \`astra-6.3 xhigh\` |
| Thread 11 | Wave 1 / Thread 0 | 4 | ~90K | \`astra-6.3 high\` | \`astra-6.3 xhigh\` |
| Thread 12 | Wave 1 / Thread 0 | 3 | ~90K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 4 | Wave 2 / Thread 0, Thread 1 | 4 | ~105K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 6 | Wave 2 / Thread 0, Thread 1, Thread 2, Thread 3, Thread 5 | 4 | ~120K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Thread 7 | Wave 2 / Thread 0, Thread 11 | 2 | ~85K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 14 | Wave 2 / Thread 0, Thread 12 | 3 | ~110K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 16 | Wave 2 / Thread 0, Thread 12 | 3 | ~105K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 17 | Wave 2 / Thread 0, Thread 12 | 2 | ~105K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Subsystem Integration 1 | Wave 3 / Thread 1, Thread 2, Thread 3, Thread 4 | 1 | ~115K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 18 | Wave 3 / Thread 0, Thread 7, Thread 12 | 4 | ~110K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Subsystem Integration 2 | Wave 4 / Subsystem Integration 1, Thread 5, Thread 6, Thread 7 | 4 | ~120K | \`astra-6.3 high\` | \`astra-6.3 xhigh\` |
| Thread 9 | Wave 5 / Subsystem Integration 2 | 2 | ~115K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Thread 13 | Wave 5 / Subsystem Integration 2, Thread 12 | 3 | ~105K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 15 | Wave 5 / Subsystem Integration 2, Thread 12 | 2 | ~100K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 19 | Wave 5 / Subsystem Integration 2, Thread 18 | 5 | ~125K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Thread 10 | Wave 6 / Subsystem Integration 2, Thread 8, Thread 9 | 2 | ~120K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Subsystem Integration 4 | Wave 6 / Thread 12, Thread 13, Thread 14, Thread 15 | 1 | ~125K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Subsystem Integration 3 | Wave 7 / Thread 8, Thread 9, Thread 10, Thread 11 | 5 | ~140K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |
| Subsystem Integration 5 | Wave 7 / Subsystem Integration 4, Thread 16, Thread 17, Thread 18, Thread 19 | 4 | ~135K | \`astra-6.3 high\` | \`astra-6.3 high\` |
| Final Thread | Wave 8 / Subsystem Integration 2, Subsystem Integration 3, Subsystem Integration 5 | 2 | ~145K | \`astra-6.3 xhigh\` | \`astra-6.3 xhigh\` |

---

#### Section B: Contract Freeze Thread

**Thread 0: Shared Contracts & Interface Freeze**
- **Wave:** Wave 0 (Sequential Prerequisite)
- **Run Thread With:** \`astra-6.3 xhigh\` — *Locks Effect schemas, native Section A–E IR, role taxonomy, and RPC payloads constraining all downstream waves.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Asymmetrical adversarial audit of shared schemas, validation bounds, and backwards compatibility.*
- **Owned Files:** \`packages/contracts/src/executionPlan.ts\`, \`packages/contracts/src/executionPlanRpc.ts\`, \`packages/contracts/src/executionPlan.test.ts\`, \`packages/contracts/src/index.ts\`
- **Est. Peak Context:** ~85K tokens

\`\`\`text
Objective:
Define and freeze all Effect Schema contracts and derived TypeScript types for CaniCode's Plan-to-Execution pipeline (native Section A–E IR, diagnostics, model role routing, compiled execution payload, and RPC request/response schemas) without implementing parser, server, or UI internals.

Exact Scope & Boundaries:
- Files to Edit/Create: packages/contracts/src/executionPlan.ts, packages/contracts/src/executionPlanRpc.ts, packages/contracts/src/executionPlan.test.ts, packages/contracts/src/index.ts
- Read-Only Reference Files (do NOT scan outside these): packages/contracts/src/baseSchemas.ts (ThreadId, PlanId, ProjectId, EnvironmentId, IsoDateTime, TrimmedNonEmptyString), packages/contracts/src/model.ts (ProviderOptionDescriptor, ProviderOptionSelection, ProviderInstanceId), packages/contracts/src/modelSelection.ts (ModelSelection codec), packages/contracts/src/workspaceFolders.ts (lines 109–144)
- Explicit Exclusions: Do not modify rpc.ts, clientRpcPermissions.ts, server.ts, packages/shared/*, apps/server/*, or apps/web/*.

Contracts & Acceptance Criteria:
- PlanThreadId: "T0", "T[1-9][0-9]{0,8}", "SI[1-9][0-9]{0,4}", and "FINAL" (distinct from runtime ThreadId).
- ThreadKind: "contract" | "micro" | "merge" | "gate".
- ModelRoleId: ^[a-z][a-z0-9_]{0,63}$ rejecting prototype-polluting keys. Built-ins: contract_architect, worker_standard, worker_complex, reviewer_standard, reviewer_adversarial, integrator.
- ModelHint { raw, model?, effort?, role? }; Pin = readonly [ProviderInstanceId, string, string]; BudgetConfig { window, ceiling, target, handoff, stop } enforcing 0 < target < handoff < stop < ceiling <= window (defaults 272000/258000/150000/180000/200000).
- ModelRoleAssignment { role, source: "workspace"|"plan"|"thread", selection: ModelSelection, effort, freshContext: true }.
- ThreadNode, SourceSpan (UTF-16 offsets, 1-based line), ThreadSourceMap, ParseDiagnostic, PlanDocument, GraphAnalysis, ExecutionPlanGraph, RoutingContext, CatalogModel, PlanningPromptConfig.
- CompiledThread, CompiledExecutionPlan (version: 1, reviewPolicy: { freshContext: true, inputs: ["acceptance", "ownedDiff", "testOutput"], maxPasses: 1, maxFixCycles: 2 }, handoffMaxWords: 250, rolesRevision, policySnapshot: string | null), PreparedPlan, PreparedPlanSummary.
- executionPlanRpc.ts schemas for executionPlans.context, list (cursor, max 25), get, check, prepare (requestId, expectedRolesRevision, expectedPolicySnapshot, expectedBindings), delete, setDefaults (CAS expectedRevision), ExecutionPlanStaleResolutionError, BindingCheckResult.
- Unit tests verify schema encode/decode, regex bounds, reserved-key rejection, budget inequalities, and reviewPolicy literal lock.

Context & Tool Hygiene:
- Preserve concurrent edits in packages/contracts/src/index.ts. Run targeted checks only: \`pnpm --filter @t3tools/contracts exec vitest run src/executionPlan.test.ts --reporter=basic && pnpm --filter @t3tools/contracts typecheck\`.
- Target peak context <=150K tokens; bail out cleanly at ~180K with a Handoff Manifest.

Deliverables:
1. Committed contract/schema files and tests passing targeted typecheck/vitest.
2. Concise Handoff Manifest (<=250 words): modified files, exported symbols, verification commands + results.

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Provide ONLY acceptance criteria, \`git diff\` of owned files, and typecheck/test output. Report contract ambiguities, breaking changes, type gaps, or edge cases with concrete evidence only. Resolve valid findings (max 2 fix cycles) and update the Handoff Manifest.
\`\`\`

---

#### Section C: Parallel Micro-Threads

**Thread 1: Native Section A–E Grammar & Span Scanner**
- **Wave / Depends On:** Wave 1 *(Depends on: \`Thread 0\`)*
- **Run Thread With:** \`astra-6.3 xhigh\` — *Stateful Markdown scanner with UTF-16 source spans, fence-length tracking, and fault-tolerant recovery for the native Section A–E format.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial parser review for fence-injection bugs, malformed inputs, and span drift.*
- **Owned Files:** \`packages/shared/src/executionPlan/grammar.ts\`, \`packages/shared/src/executionPlan/scan.ts\`, \`packages/shared/src/executionPlan/scan.test.ts\`
- **Est. Peak Context:** ~105K tokens

\`\`\`text
Objective:
Implement the canonical Section A–E grammar definition and line-oriented span-preserving scanner (\`scanPlan\`) so CaniCode natively parses multi-thread plans written in the Section A–E Markdown format.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/shared/src/executionPlan/grammar.ts, packages/shared/src/executionPlan/scan.ts, packages/shared/src/executionPlan/scan.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts (Thread 0 exports), packages/shared/src/proposedPlanText.ts (lines 1–60)
- Frozen Interfaces / Handoff Contracts: \`PLAN_LIMITS = { maxBytes: 524_288, maxThreads: 128, maxEdges: 1024, maxOwnedFiles: 5, maxReadOnlyRefs: 32, maxRoles: 64, maxDiagnostics: 256, maxTaskChars: 120_000 }\`, \`hasPlanDocumentMarker(source: string): boolean\`, \`scanPlan(source: string): PlanDocument\`
- Out of Scope: DAG solving (Thread 2), ownership/glob validation (Thread 3), prompt generator/patcher (Thread 4), role resolution (Thread 5).

Acceptance Criteria:
1. Parses Sections A–E (\`#### Section A\`..\`E\`, tolerating \`##\`..\`####\` depth, CRLF/BOM, whitespace): Section A table into \`summary[]\`; Sections B/C/D/E headers (\`**Thread 0:**\`, \`**Thread N:**\`, \`**Subsystem Integration S:**\`, \`**Final Thread:**\`) into canonical IDs (\`T0\`, \`TN\`, \`SIS\`, \`FINAL\`); metadata bullets (\`Wave\`, \`Wave / Depends On\`, \`Depends On\`, \`Run Thread With\`, \`Review Subagent Model\`, \`Owned Files\`/\`Integration Scope\`/\`Integration Surface\`, \`Est. Peak Context\`) with model hints/pins and rationales; opaque fenced prompt blocks extracting \`Files to Edit/Create\`, \`Read-Only Reference Files & Symbols\`, \`Verification Commands\`, and \`End-of-Cycle Review\` (fresh-context lock, reviewer model/tier parity, \`<=2\` fix cycles).
2. Records exact UTF-16 \`SourceSpan\`s for plan header, Section A table, thread sections/headers/metadata/prompts, and individual metadata fields.
3. Enforces 512 KiB/128-thread/256-diagnostic limits and recovers cleanly on unclosed fences, duplicate IDs, or partial plans without misparsing headings inside unclosed prompts.
4. Unit tests cover full Section A–E golden fixture, small 2-thread fixture, malformed/unclosed fences, CRLF/BOM, table/header drift, and limit overflow.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/shared exec vitest run src/executionPlan/scan.test.ts --reporter=basic && pnpm --filter @t3tools/shared typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 2: Fine-Grained DAG Solver, Leveling & Parallelism Engine**
- **Wave / Depends On:** Wave 1 *(Depends on: \`Thread 0\`)*
- **Run Thread With:** \`astra-6.3 xhigh\` — *Kahn ASAP leveling, Tarjan SCC exact cycle recovery, bipartite-matching antichain width, and staging structural invariants.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial algorithmic audit for cycle paths, cross-wave preservation, and antichain edge cases.*
- **Owned Files:** \`packages/shared/src/executionPlan/dag.ts\`, \`packages/shared/src/executionPlan/dag.test.ts\`
- **Est. Peak Context:** ~95K tokens

\`\`\`text
Objective:
Implement the thread-level DAG solver (\`solveDag\`) and runnable frontier predicate (\`runnableFrontier\`), computing topological ASAP waves, exact cycle chains, critical path, exact antichain parallelism, and structural staging rules.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/shared/src/executionPlan/dag.ts, packages/shared/src/executionPlan/dag.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts (PlanDocument, ThreadNode, DependencyEdge, WaveLayer, GraphAnalysis, ParseDiagnostic, PlanThreadId)
- Frozen Interfaces / Handoff Contracts: \`solveDag(document: PlanDocument): GraphAnalysis\`, \`runnableFrontier(plan, state): readonly PlanThreadId[]\`
- Out of Scope: Scanning (Thread 1), ownership/globs (Thread 3), roles (Thread 5), UI layout (Thread 12).

Acceptance Criteria:
1. Preserves all declared directed edges (including cross-wave edges) without transitive reduction; warns/deduplicates repeats; diagnoses dangling/self deps and marks unreachable/cyclic dependents as \`blocked\`.
2. Computes ASAP leveling (\`wave(t) = 0\` or \`1 + max(wave(d))\`) via Kahn's algorithm with deterministic canonical tie-breaking; runs Tarjan SCC on cycles to emit exact closed paths (e.g., \`T2 -> T7 -> T4 -> T2\`).
3. Computes ancestors/descendants, fan-in/fan-out, critical path (thread count), and exact antichain width (\`|V| - |maxMatching(reachability)|\`) for all nodes and \`micro\` nodes separately.
4. Validates structural rules: \`T0\` sole root & ancestor of all when present; single terminal \`gate\` reachable from all nodes; micro width >= 5 requires \`merge\` threads covering all micros in groups of 3–4 (5 micros may share 1 read-only input).
5. \`runnableFrontier\` checks direct predecessor \`"passed"\` state only (never wave barriers). Unit tests cover all cases.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/shared exec vitest run src/executionPlan/dag.test.ts --reporter=basic && pnpm --filter @t3tools/shared typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 3: Path Normalization & Bounded Glob Conflict Validator**
- **Wave / Depends On:** Wave 1 *(Depends on: \`Thread 0\`)*
- **Run Thread With:** \`astra-6.3 xhigh\` — *Security-sensitive path containment and bounded product-automaton glob intersection across incomparable DAG pairs.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial audit for path traversal escapes, false negatives in glob overlap, and state-explosion DoS.*
- **Owned Files:** \`packages/shared/src/executionPlan/ownership.ts\`, \`packages/shared/src/executionPlan/ownership.test.ts\`
- **Est. Peak Context:** ~95K tokens

\`\`\`text
Objective:
Implement repo-relative path normalization and static concurrent file-write conflict detection (\`validateOwnership\`), including bounded glob intersection for Preview and concrete 1–5 file enforcement for Prepare.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/shared/src/executionPlan/ownership.ts, packages/shared/src/executionPlan/ownership.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts (PlanDocument, GraphAnalysis, ParseDiagnostic), packages/shared/src/path.ts (isHostPath, isNetworkPath, isWindowsDrivePath)
- Frozen Interfaces / Handoff Contracts: \`normalizeRepoPath(raw)\`, \`globsOverlap(a, b, budget)\`, \`validateOwnership(document, analysis): readonly ParseDiagnostic[]\`
- Out of Scope: Filesystem glob expansion (forbidden in Phase 1), DAG reachability (Thread 2), scanner (Thread 1).

Acceptance Criteria:
1. Normalizes separators to \`/\`, Unicode to NFC, collapses \`.\` and \`//\`, rejects absolute/drive/network/\`..\`/control-char/empty/directory-only paths, enforces 4,096-byte concrete and 256-char glob limits, and compares case-folded keys while preserving display spelling.
2. Flags 0 or >5 owned files, duplicate normalized paths, owning a path also in \`readOnlyRefs\` on the same thread, and file/directory segment obstructions.
3. Checks every incomparable pair (\`a ∉ ancestors(b) && b ∉ ancestors(a)\`) even across waves; allows ancestor-ordered reuse and shared \`readOnlyRefs\`.
4. Runs bounded \`*\`/\`?\`/\`**\` product-automaton intersection capped at 250,000 product states per document with overlap witnesses, failing closed on unsupported glob syntax or budget exhaustion; flags all globs with blocking \`code: "glob"\` so Prepare requires concrete paths.
5. Unit tests cover traversal escapes, NFC/case-folding, \`*\`/\`?\`/\`**\` witnesses, \`src/a.ts\` vs \`src/ab.ts\`, ancestor ordering, and 250K cap.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/shared exec vitest run src/executionPlan/ownership.test.ts --reporter=basic && pnpm --filter @t3tools/shared typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 5: Model Role Registry & Capability Route Resolver**
- **Wave / Depends On:** Wave 1 *(Depends on: \`Thread 0\`)*
- **Run Thread With:** \`astra-6.3 xhigh\` — *3-tier precedence, provider-specific option descriptors (ohmypi \`thinking\` vs Claude \`effort\`), and fail-closed review-isolation parity.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial audit to prevent silent downgrades, option drift, or fresh-context bypass.*
- **Owned Files:** \`packages/shared/src/executionPlan/roles.ts\`, \`packages/shared/src/executionPlan/roles.test.ts\`
- **Est. Peak Context:** ~105K tokens

\`\`\`text
Objective:
Implement the built-in model role registry and capability-driven route resolver (\`resolveRoutes\`) mapping Section A–E model hints, role IDs, plan overrides, and workspace defaults onto concrete, provider-valid \`ModelSelection\` objects.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/shared/src/executionPlan/roles.ts, packages/shared/src/executionPlan/roles.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts (ModelRoleId, Pin, ModelRoleAssignment, PlanDocument, RoutingContext, CatalogModel, ParseDiagnostic), packages/contracts/src/model.ts (ProviderOptionDescriptor, ProviderOptionSelection), packages/shared/src/model.ts (createModelSelection, getProviderOptionDescriptors, resolveSelectableModel)
- Frozen Interfaces / Handoff Contracts: \`BUILT_IN_ROLES\`, \`inferRoleFromThread(thread, side): ModelRoleId\`, \`resolveRoutes(document, context): { routes, diagnostics }\`
- Out of Scope: Live provider probing or native policy IPC (Thread 9), UI pickers (Thread 16).

Acceptance Criteria:
1. Registers \`contract_architect\` (run/xhigh), \`worker_standard\` (run/high), \`worker_complex\` (run/xhigh), \`integrator\` (run/xhigh), \`reviewer_standard\` (review/high), \`reviewer_adversarial\` (review/xhigh); rejects reusing a custom role on both sides.
2. Infers role from thread kind + effort hint when explicit role ID is absent while preserving \`runWhy\`/\`reviewWhy\` verbatim.
3. Applies 3-tier precedence independently for run/review: per-thread pin > plan role override > workspace default > \`projectDefault\` + preferred effort; invalid explicit pins error without silent fallback or downgrade.
4. Maps effort to the model's advertised reasoning \`optionId\` (\`"thinking"\` for ohmypi, \`"effort"\` for Claude, \`"reasoningEffort"\` for Codex), rejecting \`"auto"\` when \`policyRequired\` is true.
5. Enforces \`reviewFresh === true\` and header-vs-prompt reviewer model/tier parity. Unit tests cover all rules.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/shared exec vitest run src/executionPlan/roles.test.ts --reporter=basic && pnpm --filter @t3tools/shared typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 8: SQLite Migration 139 & ExecutionPlans Repository**
- **Wave / Depends On:** Wave 1 *(Depends on: \`Thread 0\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Follows established \`IssueTrackerBindings\` / \`LayoutCommandApprovals\` SQLite repository patterns with clear schema spec.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Asymmetrical adversarial review of persistence integrity, CAS revisions, idempotency tombstones, and project-deletion cleanup.*
- **Owned Files:** \`apps/server/src/persistence/Migrations/139_ExecutionPlans.ts\`, \`apps/server/src/persistence/ExecutionPlans.ts\`, \`apps/server/src/persistence/ExecutionPlans.test.ts\`
- **Est. Peak Context:** ~100K tokens

\`\`\`text
Objective:
Create SQLite migration 139 (\`execution_plan_role_defaults\` and \`prepared_execution_plans\`) and the project-scoped \`ExecutionPlansRepository\` Effect service with CAS revisions, idempotent inserts, tombstone deletes, and project-deletion cleanup.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/server/src/persistence/Migrations/139_ExecutionPlans.ts, apps/server/src/persistence/ExecutionPlans.ts, apps/server/src/persistence/ExecutionPlans.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts (PreparedPlan, PreparedPlanSummary, RoleMap), apps/server/src/persistence/Migrations/112_LayoutCommandApprovals.ts, apps/server/src/persistence/IssueTrackerBindings.ts (lines 37–190), apps/server/src/provider/ProjectSettingsOverrideSweep.ts
- Frozen Interfaces / Handoff Contracts: Tables \`execution_plan_role_defaults\` and \`prepared_execution_plans\` + index \`idx_prepared_execution_plans_list\`; repository methods \`getRoleDefaults\`, \`setRoleDefaultsCas\`, \`listPrepared\`, \`getPrepared\`, \`insertPreparedIdempotent\`, \`deletePrepared\`, \`purgeForDeletedProject\`, \`sweepOrphanedProjects\`.
- Out of Scope: Registering migration 139 in Migrations.ts or wiring server layers (Subsystem Integration 3); policy/routing (Threads 9 & 10).

Acceptance Criteria:
1. \`setRoleDefaultsCas\` enforces atomic compare-and-swap on \`expectedRevision\` with typed conflict error on mismatch.
2. \`insertPreparedIdempotent\` returns existing snapshot on matching \`(project_id, request_id, request_hash)\`, rejects hash conflicts or deleted tombstones, and verifies \`expectedRolesRevision\` transactionally.
3. \`listPrepared\` returns <=25 non-deleted summaries with cursor pagination (never returning \`source\`/\`compiled_json\`); \`deletePrepared\` wipes content and retains a tombstone.
4. \`purgeForDeletedProject\` and \`sweepOrphanedProjects\` are retry-idempotent without FK assumptions. Unit tests verify all paths against in-memory SQLite.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/server exec vitest run src/persistence/ExecutionPlans.test.ts --reporter=basic && pnpm --filter @t3tools/server typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 11: RPC Method Registration, Scopes & Server Capability Flag**
- **Wave / Depends On:** Wave 1 *(Depends on: \`Thread 0\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Mechanical registration of 7 RPC methods, scopes, and capability flag using existing registry tables.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Asymmetrical adversarial review of authorization scopes and linked-environment permission boundaries.*
- **Owned Files:** \`packages/contracts/src/rpc.ts\`, \`packages/contracts/src/clientRpcPermissions.ts\`, \`packages/contracts/src/server.ts\`, \`apps/server/src/auth/RpcAuthorization.ts\`
- **Est. Peak Context:** ~90K tokens

\`\`\`text
Objective:
Register the seven \`executionPlans.*\` RPC methods in contracts, declare client/server authorization scopes, and add optional \`executionPlansV1?: boolean\` capability on \`ServerConfig\`.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/contracts/src/rpc.ts, packages/contracts/src/clientRpcPermissions.ts, packages/contracts/src/server.ts, apps/server/src/auth/RpcAuthorization.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlanRpc.ts (Thread 0), packages/contracts/src/auth.ts (lines 270–290), apps/server/src/auth/RpcAuthorization.test.ts (line 80)
- Frozen Interfaces / Handoff Contracts: \`orchestration:read\` (\`context\`, \`list\`, \`get\`, \`check\`); \`orchestration:operate\` (\`prepare\`, \`delete\`); \`settings:write\` (\`setDefaults\`).
- Out of Scope: WS handlers in apps/server/src/ws.ts (Subsystem Integration 3), client-runtime atoms (Thread 7).

Acceptance Criteria:
1. All 7 methods registered in \`rpc.ts\` with schemas and \`EnvironmentAuthorizationError\`.
2. Mutating methods declared in \`CLIENT_GUARDED_RPC_SCOPES\`; all 7 declared in \`RpcAuthorization.ts\`; \`RpcAuthorization.test.ts\` passes with 100% coverage.
3. Optional \`executionPlansV1\` added to \`ServerConfig\` for graceful backwards compatibility.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/contracts typecheck && pnpm --filter @t3tools/server exec vitest run src/auth/RpcAuthorization.test.ts --reporter=basic\`

Context & Compaction Guardrails:
- Preserve concurrent edits on \`feat/shared-composer-drafts\`. Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 12: Layout ViewModel Types & Deterministic Layered DAG Layout**
- **Wave / Depends On:** Wave 1 *(Depends on: \`Thread 0\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Self-contained pure TypeScript geometry module with deterministic barycentric ordering and SVG path routing.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review of layout determinism, cross-wave tracks, and blocked-lane bounds.*
- **Owned Files:** \`apps/web/src/components/executionPlan/types.ts\`, \`apps/web/src/components/executionPlan/layout.ts\`, \`apps/web/src/components/executionPlan/layout.test.ts\`
- **Est. Peak Context:** ~90K tokens

\`\`\`text
Objective:
Define shared web-side Preview ViewModel & worker message types (\`types.ts\`) and implement the dependency-free deterministic layered DAG layout engine (\`layoutPlan\`) supporting LR/TB wave swimlanes, cross-wave edge tracks, and a separate blocked lane.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/executionPlan/types.ts, apps/web/src/components/executionPlan/layout.ts, apps/web/src/components/executionPlan/layout.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts (ExecutionPlanGraph, WaveLayer, DependencyEdge, PlanThreadId, ParseDiagnostic, ModelRoleAssignment)
- Frozen Interfaces / Handoff Contracts: \`Orientation = "LR" | "TB"\`, \`GraphViewModel\`, \`PlanEdit\`, \`layoutPlan(graph, orientation): GraphViewModel\`
- Out of Scope: React components (Threads 14–18), Web Worker (Thread 13).

Acceptance Criteria:
1. Places valid threads in ASAP wave swimlanes; routes cross-wave edges via temporary virtual vertices without mutating the domain graph; runs bounded barycentric sweeps with deterministic ID tie-breaking.
2. Emits smooth cubic SVG paths with \`crossesWaves: boolean\` metadata and places cyclic/dangling \`blocked\` nodes into a trailing blocked lane (\`wave: null\`).
3. Deterministic across repeated calls in LR/TB orientations; <25ms on a 128-node/1,024-edge fixture. \`types.ts\` stays React-free.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run src/components/executionPlan/layout.test.ts --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 4: Native Section A–E Prompt Generator & Span Patcher**
- **Wave / Depends On:** Wave 2 *(Depends on: \`Thread 0\`, \`Thread 1\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Deterministic prompt template renderer and span-based Markdown patcher built over frozen \`grammar.ts\` and \`scanPlan\`.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review verifying round-trip parseability and fence-lengthening safety.*
- **Owned Files:** \`packages/shared/src/executionPlan/prompt.ts\`, \`packages/shared/src/executionPlan/patch.ts\`, \`packages/shared/src/executionPlan/prompt.test.ts\`, \`packages/shared/src/executionPlan/patch.test.ts\`
- **Est. Peak Context:** ~105K tokens

\`\`\`text
Objective:
Implement \`generatePlanningPrompt(config)\` targeting the native Section A–E format and \`applyPlanEdit(source, document, edit)\` for source-preserving inspector edits, role remappings, and Wave Map refreshes.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/shared/src/executionPlan/prompt.ts, packages/shared/src/executionPlan/patch.ts, packages/shared/src/executionPlan/prompt.test.ts, packages/shared/src/executionPlan/patch.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts (PlanningPromptConfig, PlanDocument, ThreadNode, SourceSpan, Pin), packages/shared/src/executionPlan/grammar.ts (Thread 1), packages/shared/src/executionPlan/scan.ts (scanPlan)
- Frozen Interfaces / Handoff Contracts: \`generatePlanningPrompt(config): string\`, \`applyPlanEdit(source, document, edit): { ok: true; source } | { ok: false; reason }\`
- Out of Scope: Full \`parsePlanDocument\` / compilation (Thread 6), UI editor (Thread 15).

Acceptance Criteria:
1. \`generatePlanningPrompt\` uses single-pass non-recursive substitution and LF endings, injecting JSON-encoded inputs and a compact valid Section A–E example derived solely from supplied catalog triples; round-trip test parses the example cleanly via \`scanPlan\`.
2. \`applyPlanEdit\` patches UTF-16 \`SourceSpan\`s in descending offset order, preserves unrelated prose/comments, widens prompt fences automatically if edited content contains backtick runs >= fence length, supports \`refresh-summary\` for Section A only, and rejects stale spans cleanly.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/shared exec vitest run src/executionPlan/prompt.test.ts src/executionPlan/patch.test.ts --reporter=basic && pnpm --filter @t3tools/shared typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 6: Plan Document Orchestrator & Frozen Execution Compiler**
- **Wave / Depends On:** Wave 2 *(Depends on: \`Thread 0\`, \`Thread 1\`, \`Thread 2\`, \`Thread 3\`, \`Thread 5\`)*
- **Run Thread With:** \`astra-6.3 xhigh\` — *Authoritative parse-validate-compile pipeline, Wave Map reconciliation, budget gates, and deep-frozen \`CompiledExecutionPlan\` output.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial security and invariant audit of compile gating, diagnostic overflow, and 120K worker message limits.*
- **Owned Files:** \`packages/shared/src/executionPlan/document.ts\`, \`packages/shared/src/executionPlan/compile.ts\`, \`packages/shared/src/executionPlan/document.test.ts\`, \`packages/shared/src/executionPlan/compile.test.ts\`
- **Est. Peak Context:** ~120K tokens

\`\`\`text
Objective:
Compose \`scanPlan\`, \`solveDag\`, \`validateOwnership\`, and \`resolveRoutes\` into \`parsePlanDocument\`, and implement \`compileExecutionPlan\` + \`renderTask\` to produce a schema-validated, recursively frozen \`CompiledExecutionPlan\`.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/shared/src/executionPlan/document.ts, packages/shared/src/executionPlan/compile.ts, packages/shared/src/executionPlan/document.test.ts, packages/shared/src/executionPlan/compile.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts, packages/shared/src/executionPlan/scan.ts, dag.ts, ownership.ts, roles.ts
- Frozen Interfaces / Handoff Contracts: \`parsePlanDocument(source, context): ExecutionPlanGraph\`, \`compileExecutionPlan(graph, target)\`, \`renderTask(thread, budget): string\`
- Out of Scope: Package exports (Subsystem Integration 2), server persistence/RPC (Threads 8–10).

Acceptance Criteria:
1. \`parsePlanDocument\` runs scan -> DAG -> ownership -> budget thresholds (\`>150K\` warn, \`>=180K\` handoff warn, \`>=200K\` error, \`>=258K\` ceiling error, \`>272K\` window error) -> Section A Wave Map drift warnings -> role resolution, capping surfaced diagnostics at 256 with a blocking overflow notice.
2. \`compileExecutionPlan\` rejects any error diagnostic, missing run/review assignment, \`renderTask\` >120,000 UTF-16 units, or schema decode failure; returns a fresh, recursively \`Object.freeze\`'d JSON-serializable payload excluding spans, UI state, credentials, and runtime IDs.
3. Tests parse and compile a full multi-wave Section A–E plan plus negative cases (globs, cycles, >200K budgets, missing review routes).

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/shared exec vitest run src/executionPlan/document.test.ts src/executionPlan/compile.test.ts --reporter=basic && pnpm --filter @t3tools/shared typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 7: Client-Runtime ExecutionPlan Query & Command Atoms**
- **Wave / Depends On:** Wave 2 *(Depends on: \`Thread 0\`, \`Thread 11\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Standard Effect query/command atom wrappers mirroring existing \`issueTrackers.ts\` and \`filesystem.ts\` client-runtime modules.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review of environment scoping, cache invalidation, and serialized mutations.*
- **Owned Files:** \`packages/client-runtime/src/state/executionPlans.ts\`, \`packages/client-runtime/src/state/executionPlans.test.ts\`
- **Est. Peak Context:** ~85K tokens

\`\`\`text
Objective:
Implement environment-scoped Effect query atom families and serialized RPC command atoms in \`packages/client-runtime\` for all seven \`executionPlans.*\` RPC methods.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: packages/client-runtime/src/state/executionPlans.ts, packages/client-runtime/src/state/executionPlans.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlanRpc.ts, packages/contracts/src/rpc.ts, packages/client-runtime/src/state/issueTrackers.ts (lines 29–70), packages/client-runtime/src/state/filesystem.ts (lines 278–294)
- Frozen Interfaces / Handoff Contracts: \`executionPlanContextQueryAtomFamily\`, \`preparedExecutionPlansQueryAtomFamily\`, \`preparedExecutionPlanQueryAtomFamily\`, \`checkExecutionPlanBindingsCommand\`, \`prepareExecutionPlanCommand\`, \`deletePreparedExecutionPlanCommand\`, \`setExecutionPlanRoleDefaultsCommand\`, \`hasExecutionPlansCapability(serverConfig)\`.
- Out of Scope: Package barrel exports (Subsystem Integration 2), web React hooks (Threads 13 & 18).

Acceptance Criteria:
1. Queries and mutations strictly scoped by \`(environmentId, projectId)\` with no cross-environment fallback.
2. \`prepare\`/\`delete\` refresh \`preparedExecutionPlansQueryAtomFamily\` on settle; \`setDefaults\` refreshes \`executionPlanContextQueryAtomFamily\` on settle; mutations serialize per project/environment.
3. \`hasExecutionPlansCapability\` safely checks optional \`executionPlansV1 === true\`. Unit tests verify caching, refresh, stale-error passthrough, and capability detection.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/client-runtime exec vitest run src/state/executionPlans.test.ts --reporter=basic && pnpm --filter @t3tools/client-runtime typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 14: Interactive Wave-Swimlane Canvas & Thread Cards**
- **Wave / Depends On:** Wave 2 *(Depends on: \`Thread 0\`, \`Thread 12\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Bounded React + SVG presentation component following \`docs/internals/10_web-ui.md\` and \`14_i18n.md\`.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review of accessibility, dependency highlighting, and responsive fallback.*
- **Owned Files:** \`apps/web/src/components/executionPlan/PlanCanvas.tsx\`, \`apps/web/src/components/executionPlan/ThreadCard.tsx\`, \`apps/web/src/components/executionPlan/PlanCanvas.browser.test.tsx\`
- **Est. Peak Context:** ~110K tokens

\`\`\`text
Objective:
Build the interactive Wave-Swimlane Canvas (\`PlanCanvas\`) and accessible HTML \`ThreadCard\` components over the SVG dependency edge layer, supporting LR/TB orientation, zoom/fit/reset, upstream/downstream highlighting, and narrow-viewport list fallback.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/executionPlan/PlanCanvas.tsx, apps/web/src/components/executionPlan/ThreadCard.tsx, apps/web/src/components/executionPlan/PlanCanvas.browser.test.tsx
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts, apps/web/src/components/executionPlan/types.ts, apps/web/src/components/ui/badge.tsx, button.tsx, toggle-group.tsx, apps/web/test/render.tsx, docs/internals/10_web-ui.md, docs/internals/14_i18n.md
- Frozen Interfaces / Handoff Contracts: \`PlanCanvas({ graph, viewModel, orientation, selectedId, onSelect, onOrientationChange })\`, \`ThreadCard({ thread, route, diagnostics, highlightState, selected, onSelect, onHover })\`
- Out of Scope: Web Worker (Thread 13), Inspector (Thread 17), RolePanel (Thread 16), Route wiring (Subsystem Integration 5).

Acceptance Criteria:
1. Renders wave swimlanes + optional blocked lane, SVG directed edges (distinguishing cross-wave edges), and HTML button \`ThreadCard\`s showing ID, title, kind badge, file count + conflict badge, context pill, Run/Review model+effort badges, and pin indicator.
2. Hover/focus/selection highlights full upstream/downstream chain (direct vs transitive) and dims unrelated nodes/edges; Escape clears selection and restores focus.
3. Zoom/fit/reset, LR/TB toggle, reduced-motion, keyboard traversal, narrow-viewport list mode, GT i18n UI copy, and React Compiler conventions (no manual \`useMemo\`/\`useCallback\`). Browser tests cover all interactions.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/PlanCanvas.browser.test.tsx --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 16: Model Role Mapping Panel & Readiness Validation Bar**
- **Wave / Depends On:** Wave 2 *(Depends on: \`Thread 0\`, \`Thread 12\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Focused UI panel and top validation bar reusing existing \`ProviderModelPicker\` and \`components/ui\` primitives.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review of Prepare-gate disabling conditions and role-remap counters.*
- **Owned Files:** \`apps/web/src/components/executionPlan/RolePanel.tsx\`, \`apps/web/src/components/executionPlan/ReadinessBar.tsx\`, \`apps/web/src/components/executionPlan/RolePanel.browser.test.tsx\`
- **Est. Peak Context:** ~105K tokens

\`\`\`text
Objective:
Implement the global \`RolePanel\` (one-click role-to-model/effort remapping + explicit save/reset workspace defaults) and the top \`ReadinessBar\` (graph metrics, diagnostic jumper, and gated Prepare CTA).

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/executionPlan/RolePanel.tsx, apps/web/src/components/executionPlan/ReadinessBar.tsx, apps/web/src/components/executionPlan/RolePanel.browser.test.tsx
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts, apps/web/src/components/executionPlan/types.ts, apps/web/src/components/settings/ProjectDefaultsSettings.tsx (lines 53–160), apps/web/src/components/ui/badge.tsx, button.tsx, select.tsx, alert.tsx, apps/web/test/render.tsx
- Frozen Interfaces / Handoff Contracts: \`RolePanel({ graph, catalog, defaults, canSaveDefaults, onMapRole, onSaveDefaults, onResetDefaults })\`, \`ReadinessBar({ graph, readiness, onJumpToDiagnostic, onRefreshSummary, onPrepare })\`
- Out of Scope: ThreadInspector (Thread 17), PrepareConfirmDialog (Thread 18), RPC commands (Thread 7).

Acceptance Criteria:
1. \`RolePanel\` separates Run/Review roles, shows model + effort selectors (filtered to \`efforts\`/\`reviewEfforts\`), affected unpinned thread count, unaffected pinned count, Reset action, and explicit Save Workspace Defaults gated on \`settings:write\` + capability.
2. \`ReadinessBar\` shows thread count, waves, critical-path depth, max parallelism, error/warning counts with diagnostic jump, optional "Refresh Wave Map", and "Prepare plan" disabled whenever analyzing/checking, stale, blocking errors > 0, dirty inspector, capability missing, disconnected, or lacking \`orchestration:operate\`.
3. Browser tests verify counters, pin preservation, Prepare gating, and diagnostic jump.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/RolePanel.browser.test.tsx --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 17: Thread Inspector Drawer & Per-Thread Override Editor**
- **Wave / Depends On:** Wave 2 *(Depends on: \`Thread 0\`, \`Thread 12\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Self-contained \`Sheet\` drawer editing a single \`ThreadNode\` and emitting structured \`ThreadPatch\` events.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review verifying fresh-context lock, dirty-state reporting, and stale-patch handling.*
- **Owned Files:** \`apps/web/src/components/executionPlan/ThreadInspector.tsx\`, \`apps/web/src/components/executionPlan/ThreadInspector.browser.test.tsx\`
- **Est. Peak Context:** ~105K tokens

\`\`\`text
Objective:
Implement the \`ThreadInspector\` side drawer using \`Sheet\` so users inspect/edit a thread's title, dependencies, owned files, read-only refs, context budget, prompt, and per-thread Run/Review overrides with live validation feedback.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/executionPlan/ThreadInspector.tsx, apps/web/src/components/executionPlan/ThreadInspector.browser.test.tsx
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts, apps/web/src/components/executionPlan/types.ts, apps/web/src/components/ui/sheet.tsx, textarea.tsx, input.tsx, select.tsx, badge.tsx, button.tsx, apps/web/test/render.tsx
- Frozen Interfaces / Handoff Contracts: \`ThreadInspector({ thread, graph, catalog, draftRevision, open, onApplyPatch, onDirtyChange, onClose })\`
- Out of Scope: Span patching (Thread 4), Web Worker (Thread 13), RolePanel (Thread 16).

Acceptance Criteria:
1. Displays canonical ID, kind, computed wave, direct upstream/downstream links, full instance+slug for Run/Review, and original \`runWhy\`/\`reviewWhy\` verbatim.
2. Edits title, \`dependsOn\`, \`ownedFiles\` (1–5 counter + inline conflict/glob badges), \`readOnlyRefs\`, \`estPeakContext\`, prompt, and per-thread \`runModel\`/\`reviewModel\` pins (with clear/reset); locks \`reviewFresh: true\` read-only.
3. Signals unapplied edits via \`onDirtyChange\` and attaches \`draftRevision\` so stale edits trigger reload instead of clobbering newer source edits. Browser tests cover all flows.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/ThreadInspector.browser.test.tsx --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 18: Prepared Plans List, Confirm Dialog & In-Memory Plan Import Store**
- **Wave / Depends On:** Wave 3 *(Depends on: \`Thread 0\`, \`Thread 7\`, \`Thread 12\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Focused UI list/dialog components plus short-lived in-memory handoff store mirroring \`resumeSessionDialogState.ts\`.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review of confirmation-parity display, one-shot import consumption, and immutability semantics.*
- **Owned Files:** \`apps/web/src/components/executionPlan/planImport.ts\`, \`apps/web/src/components/executionPlan/PreparedPlans.tsx\`, \`apps/web/src/components/executionPlan/PrepareConfirmDialog.tsx\`, \`apps/web/src/components/executionPlan/PreparedPlans.browser.test.tsx\`
- **Est. Peak Context:** ~110K tokens

\`\`\`text
Objective:
Implement the short-lived scoped in-memory plan handoff store (\`planImport.ts\`), \`PreparedPlans\` saved-snapshot list, and explicit \`PrepareConfirmDialog\` showing resolved bindings and warnings before server persistence.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/executionPlan/planImport.ts, apps/web/src/components/executionPlan/PreparedPlans.tsx, apps/web/src/components/executionPlan/PrepareConfirmDialog.tsx, apps/web/src/components/executionPlan/PreparedPlans.browser.test.tsx
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlan.ts, packages/client-runtime/src/state/executionPlans.ts (Thread 7), apps/web/src/components/resumeSessionDialogState.ts (lines 1–20), apps/web/src/components/ui/dialog.tsx, button.tsx, badge.tsx, alert.tsx, scroll-area.tsx, apps/web/test/render.tsx
- Frozen Interfaces / Handoff Contracts: \`stagePlanImport({ environmentId, projectId, source, origin }): string\`, \`consumePlanImport(token, expectedScope)\`, \`PreparedPlans(...)\`, \`PrepareConfirmDialog(...)\`
- Out of Scope: Chat/Sidebar/Palette triggers (Thread 19), full ExecutionPlanPage assembly (Subsystem Integration 5).

Acceptance Criteria:
1. \`planImport.ts\` stages raw plan text in memory keyed by opaque token + \`(environmentId, projectId)\` with single-consume semantics (never placing raw plans in URLs; bypassing 8K prompt-link and 32 KiB paste-folding limits).
2. \`PreparedPlans\` lists saved snapshots and supports open (immutable), clone-to-draft, and delete.
3. \`PrepareConfirmDialog\` displays exact resolved Run/Review \`ModelSelection\`s, non-blocking warnings, structured stale-resolution errors, and an explicit non-execution notice. Browser tests cover all flows.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/PreparedPlans.browser.test.tsx --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 9: Non-Mutating Server Routing & Policy Preflight Service**
- **Wave / Depends On:** Wave 5 *(Depends on: \`Subsystem Integration 2\`)*
- **Run Thread With:** \`astra-6.3 xhigh\` — *Security/policy boundary integrating \`ProviderRegistry\`, \`ohmypi\` read-only/scoped profiles, and read-only native policy route evaluation.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial audit verifying zero mutations (no \`PolicySink.plan\` / \`CoreSink.reserve\`), fail-closed \`xhigh\` reviewer checks, and zero silent downgrades.*
- **Owned Files:** \`apps/server/src/executionPlans/Routing.ts\`, \`apps/server/src/executionPlans/Routing.test.ts\`
- **Est. Peak Context:** ~115K tokens

\`\`\`text
Objective:
Implement the non-mutating server routing and policy preflight service (\`ExecutionPlanRouting\`) building the project's eligible \`CatalogModel[]\` and validating requested run/review \`ModelSelection\` bindings against provider descriptors, \`ohmypi\` isolation profiles, and active policy packs.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/server/src/executionPlans/Routing.ts, apps/server/src/executionPlans/Routing.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/shared/src/executionPlan/index.ts (Subsystem Integration 2), apps/server/src/provider/ProviderRegistry.ts (getProviders, delegationEffort), packages/shared/src/projectSettings.ts (resolveProjectSettings), packages/provider-ohmypi/src/server/adapter.ts (lines 110–190), apps/server/src/mcp/OrchestratorMcpService.ts (lines 606–771), apps/server/src/native/CanicodeNativeClient.ts (read-only \`evaluatePolicy\`)
- Frozen Interfaces / Handoff Contracts: \`buildRoutingContext(projectId)\`, \`checkBindings(projectId, bindings)\`
- Out of Scope: Authoritative prepare/save orchestration (Thread 10), SQLite storage (Thread 8), WS wiring (Subsystem Integration 3).

Acceptance Criteria:
1. Projects only enabled, selectable provider instances/models for \`projectId\` with exact \`optionId\` (\`"thinking"\` for ohmypi, \`"effort"\` for Claude), run \`efforts\`, and enforceable \`reviewEfforts\`; never leaks credentials or hidden account metadata.
2. Validates explicit options via \`validateModelOptions\`; rejects \`"auto"\` on policy-governed \`ohmypi\` bindings.
3. When a policy pack is active, calls read-only \`CanicodeNativeClient.evaluatePolicy\` with explicit model, role, effort, standard mode, and \`isolated_read_only: true\` for reviewers; NEVER calls \`PolicySink.plan\`, \`PolicySink.record\`, or \`CoreSink.reserve\`.
4. Fails closed when active policy rejects an \`xhigh\` reviewer or read-only profile is unavailable, emitting \`code: "policy"\` while keeping the requested tier visible (zero silent downgrade or provider swap). Unit tests verify all cases and zero mutations.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/server exec vitest run src/executionPlans/Routing.test.ts --reporter=basic && pnpm --filter @t3tools/server typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 13: Web Worker Analysis Pipeline & Live Draft Hook**
- **Wave / Depends On:** Wave 5 *(Depends on: \`Subsystem Integration 2\`, \`Thread 12\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Dedicated module worker and revision-guarded React hook following \`BinaryViewer.tsx\` worker conventions.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review of stale-response discarding, single in-flight queueing, and structured edit patching.*
- **Owned Files:** \`apps/web/src/components/executionPlan/plan.worker.ts\`, \`apps/web/src/components/executionPlan/usePlanDraft.ts\`, \`apps/web/src/components/executionPlan/usePlanDraft.test.ts\`
- **Est. Peak Context:** ~105K tokens

\`\`\`text
Objective:
Implement the dedicated module Web Worker (\`plan.worker.ts\`) running \`parsePlanDocument\` + \`layoutPlan\` off the main thread, and \`usePlanDraft\` managing raw Markdown as the single editable source of truth with revision-safe updates.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/executionPlan/plan.worker.ts, apps/web/src/components/executionPlan/usePlanDraft.ts, apps/web/src/components/executionPlan/usePlanDraft.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/shared/src/executionPlan/index.ts (\`parsePlanDocument\`, \`applyPlanEdit\`), apps/web/src/components/executionPlan/types.ts, apps/web/src/components/executionPlan/layout.ts (\`layoutPlan\`), apps/web/src/components/files/BinaryViewer.tsx (module worker pattern)
- Frozen Interfaces / Handoff Contracts: \`usePlanDraft({ environmentId, projectId, routingContext, orientation, initialSource })\`
- Out of Scope: RPC calls (Thread 7 / Subsystem Integration 5), UI components (Threads 14–18).

Acceptance Criteria:
1. Worker accepts scoped revisioned messages (\`requestId\`, \`environmentId\`, \`projectId\`, \`draftRevision\`, \`catalogGeneration\`, \`orientation\`, \`source\`, \`routingContext\`) and returns \`{ graph, viewModel }\`.
2. \`usePlanDraft\` enforces at most 1 in-flight job + 1 latest pending revision, debounces raw typing (~120ms), dispatches committed structured \`PlanEdit\`s immediately via \`applyPlanEdit\`, and drops mismatched/stale responses.
3. Unit tests cover out-of-order response discarding, rapid coalescing, structured patching, and stale-revision rejection.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run src/components/executionPlan/usePlanDraft.test.ts --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 15: Source Editor, File/Paste Importer & Prompt Generator UI**
- **Wave / Depends On:** Wave 5 *(Depends on: \`Subsystem Integration 2\`, \`Thread 12\`)*
- **Run Thread With:** \`astra-6.3 high\` — *UI source/prompt studio reusing \`ThemeImportDialog\` file/paste patterns and \`useNewThreadHandler\` draft seeding.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review verifying 512 KiB validation, non-sending draft handoff, and diagnostic line jump.*
- **Owned Files:** \`apps/web/src/components/executionPlan/PlanSource.tsx\`, \`apps/web/src/components/executionPlan/PlanSource.browser.test.tsx\`
- **Est. Peak Context:** ~100K tokens

\`\`\`text
Objective:
Build \`PlanSource\` providing raw Section A–E Markdown editing, \`.md\`/\`.txt\` file upload/drop + clipboard paste import, diagnostic line-jump selection, and the configurable Planning Prompt Generator panel (Copy / Open Planning Draft / Regenerate).

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/executionPlan/PlanSource.tsx, apps/web/src/components/executionPlan/PlanSource.browser.test.tsx
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/shared/src/executionPlan/index.ts (\`generatePlanningPrompt\`, \`PLAN_LIMITS\`), apps/web/src/components/executionPlan/types.ts, apps/web/src/components/settings/ThemeImportDialog.tsx (lines 480–560), apps/web/src/hooks/useHandleNewThread.ts (lines 100–130), apps/web/src/components/ui/textarea.tsx, button.tsx, input.tsx, alert.tsx, toggle-group.tsx, apps/web/test/render.tsx
- Frozen Interfaces / Handoff Contracts: \`PlanSource({ source, diagnostics, jumpToSpan, promptConfig, onSourceChange, onOpenPlanningDraft })\`
- Out of Scope: Web Worker (Thread 13), PlanCanvas (Thread 14), Route shell (Subsystem Integration 5).

Acceptance Criteria:
1. Edits raw Markdown in \`Textarea\` with UTF-16 \`jumpToSpan\` focus/selection; accepts \`.md\`/\`.txt\` drop or file upload enforcing the 512 KiB UTF-8 cap with inline \`Alert\` (never silently truncating or folding).
2. Prompt Generator configures \`goal\`, \`repoContext\`, and budget overrides, renders \`generatePlanningPrompt\`, and offers Copy, Open planning draft (never auto-sending or clobbering existing draft), and Regenerate. Browser tests cover all flows.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/PlanSource.browser.test.tsx --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 19: Chat Plan Card, Sidebar & Command Palette Entry Points**
- **Wave / Depends On:** Wave 5 *(Depends on: \`Subsystem Integration 2\`, \`Thread 18\`)*
- **Run Thread With:** \`astra-6.3 high\` — *Scoped navigation entry points connecting existing CaniCode chat/sidebar/palette surfaces to \`/execution-plans\` via \`stagePlanImport\`.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard isolated review ensuring zero raw-plan URL leakage and preservation of existing menu actions.*
- **Owned Files:** \`apps/web/src/components/chat/ProposedPlanCard.tsx\`, \`apps/web/src/components/chat/TimelineAssistantRows.tsx\`, \`apps/web/src/components/CommandPalette.tsx\`, \`apps/web/src/components/Sidebar.tsx\`, \`apps/web/src/components/executionPlan/planEntries.browser.test.tsx\`
- **Est. Peak Context:** ~125K tokens

\`\`\`text
Objective:
Wire native entry points into \`ProposedPlanCard\`, completed assistant Markdown rows matching \`hasPlanDocumentMarker\`, \`Sidebar\` project menu, and \`CommandPalette\` to open plans in \`/execution-plans\`.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/web/src/components/chat/ProposedPlanCard.tsx, apps/web/src/components/chat/TimelineAssistantRows.tsx, apps/web/src/components/CommandPalette.tsx, apps/web/src/components/Sidebar.tsx, apps/web/src/components/executionPlan/planEntries.browser.test.tsx
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/shared/src/executionPlan/index.ts (\`hasPlanDocumentMarker\`), apps/web/src/components/executionPlan/planImport.ts (\`stagePlanImport\`), apps/web/src/components/chat/ProposedPlanCard.browser.test.tsx, apps/web/src/components/CommandPalette.browser.test.tsx (lines 149–190)
- Frozen Interfaces / Handoff Contracts: Navigate to \`/execution-plans\` with \`{ env, project, importToken?, prepared? }\`.
- Out of Scope: Route file \`_chat.execution-plans.tsx\` and \`ExecutionPlanPage.tsx\` (Subsystem Integration 5).

Acceptance Criteria:
1. \`ProposedPlanCard\` adds "Preview execution plan" staging raw \`planMarkdown\` via \`stagePlanImport\`; \`TimelineAssistantRows\` adds "Open in Preview" on non-streaming assistant rows matching \`hasPlanDocumentMarker\`.
2. \`CommandPalette\` adds \`action:execution-plans\` and \`Sidebar\` project folder menu adds "Execution plans…".
3. Zero raw plan text in URLs; opening Preview never approves a proposed plan or triggers work. Browser tests verify all four entry points.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/planEntries.browser.test.tsx src/components/chat/ProposedPlanCard.browser.test.tsx --reporter=basic && pnpm --filter @t3tools/web typecheck\`

Context & Compaction Guardrails:
- Preserve concurrent edits in Sidebar.tsx and CommandPalette.tsx. Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

**Thread 10: Authoritative ExecutionPlans Server Service**
- **Wave / Depends On:** Wave 6 *(Depends on: \`Subsystem Integration 2\`, \`Thread 8\`, \`Thread 9\`)*
- **Run Thread With:** \`astra-6.3 xhigh\` — *Server-authoritative validation, re-parse/compile gate, confirmed-binding parity check, and transactional persistence with zero execution side effects.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Asymmetrical adversarial review of TOCTOU races, idempotency hash verification, and project-membership checks.*
- **Owned Files:** \`apps/server/src/executionPlans/Service.ts\`, \`apps/server/src/executionPlans/Service.test.ts\`
- **Est. Peak Context:** ~120K tokens

\`\`\`text
Objective:
Implement \`ExecutionPlansService\` orchestrating the authoritative \`context\`, \`list\`, \`get\`, \`check\`, \`prepare\`, \`delete\`, and \`setDefaults\` operations on the owning server.

Exact Scope & Zero-Discovery Map:
- Files to Edit/Create: apps/server/src/executionPlans/Service.ts, apps/server/src/executionPlans/Service.test.ts
- Read-Only Reference Files & Symbols (do NOT explore unrelated directories): packages/contracts/src/executionPlanRpc.ts, packages/shared/src/executionPlan/index.ts (\`parsePlanDocument\`, \`compileExecutionPlan\`, \`PLAN_LIMITS\`), apps/server/src/persistence/ExecutionPlans.ts (\`ExecutionPlansRepository\`), apps/server/src/executionPlans/Routing.ts (\`ExecutionPlanRouting\`), apps/server/src/project/ProjectService.ts
- Frozen Interfaces / Handoff Contracts: \`ExecutionPlansService\` deriving \`environmentId\` from server context only.
- Out of Scope: WS/server/ProjectService wiring (Subsystem Integration 3); thread launching or worktree creation (forbidden in Phase 1).

Acceptance Criteria:
1. Checks active project membership on every call and enforces 512 KiB UTF-8 limit on \`prepare\`.
2. \`prepare\` runs idempotency check (\`requestId\` + SHA-256 hash) -> reload defaults/routing -> independent \`parsePlanDocument\` -> \`checkBindings\` -> parity check against \`expectedBindings\`/\`expectedRolesRevision\`/\`expectedPolicySnapshot\` -> \`compileExecutionPlan\` -> transactional insert.
3. Rejects drift with \`ExecutionPlanStaleResolutionError\`; validates \`setDefaults\` via \`ExecutionPlanRouting\` before CAS write; never imports \`ThreadLaunchService\`, \`Orchestrator\`, \`CoreSink.reserve\`, or \`PolicySink.plan\`. Unit tests cover all paths.

Verification Commands (Scoped & Quiet):
- \`pnpm --filter @t3tools/server exec vitest run src/executionPlans/Service.test.ts --reporter=basic && pnpm --filter @t3tools/server typecheck\`

Context & Compaction Guardrails:
- Stay strictly within listed files; target <=150K tokens; bail out cleanly at ~180K–200K with partial Handoff Manifest.

Deliverables:
1. Clean diff strictly within owned files passing targeted verification.
2. Concise Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY acceptance criteria/contracts, \`git diff\` of owned files, and targeted verification output. Report concrete defects/edge cases only (max 2 fix cycles).
\`\`\`

---

#### Section D: Subsystem Integration Threads

**Subsystem Integration 1: Shared Parsing, DAG & Ownership Core Merge**
- **Depends On:** Completion and passing reviews of \`Thread 1\`, \`Thread 2\`, \`Thread 3\`, \`Thread 4\`
- **Run Thread With:** \`astra-6.3 high\` — *Reconciles four pure \`packages/shared/src/executionPlan/\` modules and validates cross-module invariants.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard subsystem integration review of cross-module contracts and round-trip fixtures.*
- **Integration Scope:** \`packages/shared/src/executionPlan/core.integration.test.ts\`
- **Est. Peak Context:** ~115K tokens

\`\`\`text
Objective:
Merge and reconcile \`Thread 1\`, \`Thread 2\`, \`Thread 3\`, and \`Thread 4\` within \`packages/shared/src/executionPlan/\` and verify scanner -> DAG -> ownership -> patcher interoperability.

Context Discipline (Manifest-First):
- Ingest ONLY Handoff Manifests and \`git diff\` outputs from \`Thread 1\`, \`Thread 2\`, \`Thread 3\`, and \`Thread 4\`, plus \`packages/contracts/src/executionPlan.ts\`. Do NOT read full session logs or unrelated packages.

Tasks:
1. Verify assigned threads closed with passing reviews and merge their patches cleanly, reconciling any local type/helper drift across \`grammar.ts\`, \`scan.ts\`, \`dag.ts\`, \`ownership.ts\`, \`prompt.ts\`, and \`patch.ts\`.
2. Add \`packages/shared/src/executionPlan/core.integration.test.ts\` verifying: \`generatePlanningPrompt\` example -> \`scanPlan\` -> \`solveDag\` -> \`validateOwnership\` passes cleanly, and \`applyPlanEdit\` updates DAG waves and ownership conflict state deterministically.
3. Run scoped checks: \`pnpm --filter @t3tools/shared exec vitest run src/executionPlan/ --reporter=basic && pnpm --filter @t3tools/shared typecheck\`.
4. Emit a condensed Subsystem Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY the Subsystem Handoff Manifest, combined subsystem diff, and subsystem test results. Report concrete defects/regressions only (max 2 cycles).
\`\`\`

---

**Subsystem Integration 2: Shared Compiler Exports & Client-Runtime Merge**
- **Depends On:** Completion and passing reviews of \`Subsystem Integration 1\`, \`Thread 5\`, \`Thread 6\`, \`Thread 7\`
- **Run Thread With:** \`astra-6.3 high\` — *Wires public subpath exports for \`packages/shared\` and \`packages/client-runtime\` and verifies end-to-end compiler builds.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial review of exported package entrypoints, browser safety (zero server imports in shared), and compiler contract stability.*
- **Integration Scope:** \`packages/shared/src/executionPlan/index.ts\`, \`packages/shared/package.json\`, \`packages/client-runtime/package.json\`, \`packages/client-runtime/src/index.ts\`
- **Est. Peak Context:** ~120K tokens

\`\`\`text
Objective:
Merge \`Subsystem Integration 1\`, \`Thread 5\`, \`Thread 6\`, and \`Thread 7\`, expose \`./executionPlan\` in \`packages/shared\`, export client-runtime atoms, and verify both packages build cleanly for browser and server consumers.

Context Discipline (Manifest-First):
- Ingest ONLY Handoff Manifests and \`git diff\` outputs from \`Subsystem Integration 1\`, \`Thread 5\`, \`Thread 6\`, and \`Thread 7\`, plus \`packages/shared/package.json\` and \`packages/client-runtime/package.json\`.

Tasks:
1. Verify upstream reviews passed and merge cleanly; create \`packages/shared/src/executionPlan/index.ts\` and register \`./executionPlan\` (\`types\`/\`import\`) in \`packages/shared/package.json\`; export \`executionPlans\` atoms from \`packages/client-runtime/src/index.ts\`.
2. Confirm zero Node/server-only imports in \`packages/shared/src/executionPlan/*\` and run scoped checks: \`pnpm --filter @t3tools/contracts typecheck && pnpm --filter @t3tools/shared exec vitest run src/executionPlan/ --reporter=basic && pnpm --filter @t3tools/shared typecheck && pnpm --filter @t3tools/client-runtime exec vitest run src/state/executionPlans.test.ts --reporter=basic && pnpm --filter @t3tools/client-runtime typecheck\`.
3. Emit a condensed Subsystem Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY the Subsystem Handoff Manifest, combined subsystem diff (focusing on package exports), and test results. Report concrete defects/browser leaks only (max 2 cycles).
\`\`\`

---

**Subsystem Integration 4: Web Visualization & Source Studio Merge**
- **Depends On:** Completion and passing reviews of \`Thread 12\`, \`Thread 13\`, \`Thread 14\`, \`Thread 15\`
- **Run Thread With:** \`astra-6.3 high\` — *Reconciles layout engine, module worker hook, interactive canvas, and source/prompt studio within \`apps/web/src/components/executionPlan/\`.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard subsystem integration review of worker-to-canvas live updates and diagnostic line jumps.*
- **Integration Scope:** \`apps/web/src/components/executionPlan/CanvasStudio.integration.browser.test.tsx\`
- **Est. Peak Context:** ~125K tokens

\`\`\`text
Objective:
Merge and reconcile \`Thread 12\`, \`Thread 13\`, \`Thread 14\`, and \`Thread 15\` within the Web Visualization & Source Studio boundary and verify live source -> worker -> layout -> canvas updates.

Context Discipline (Manifest-First):
- Ingest ONLY Handoff Manifests and \`git diff\` outputs from \`Thread 12\`, \`Thread 13\`, \`Thread 14\`, and \`Thread 15\`, plus \`apps/web/src/components/executionPlan/types.ts\`.

Tasks:
1. Verify assigned threads closed with passing reviews, merge cleanly, and reconcile any prop/ViewModel drift.
2. Add \`CanvasStudio.integration.browser.test.tsx\` verifying live edit in \`PlanSource\` updates \`PlanCanvas\` swimlanes/cross-wave edges via worker/pipeline and preserves focus across orientation toggles.
3. Run scoped checks: \`pnpm --filter @t3tools/web exec vitest run src/components/executionPlan/layout.test.ts src/components/executionPlan/usePlanDraft.test.ts --reporter=basic && pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/PlanCanvas.browser.test.tsx src/components/executionPlan/PlanSource.browser.test.tsx src/components/executionPlan/CanvasStudio.integration.browser.test.tsx --reporter=basic\`.
4. Emit a condensed Subsystem Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY the Subsystem Handoff Manifest, combined subsystem diff, and test results. Report concrete defects/regressions only (max 2 cycles).
\`\`\`

---

**Subsystem Integration 3: Server Persistence, Preflight & WS RPC Merge**
- **Depends On:** Completion and passing reviews of \`Thread 8\`, \`Thread 9\`, \`Thread 10\`, \`Thread 11\`
- **Run Thread With:** \`astra-6.3 xhigh\` — *Wires SQLite migration 139, Effect server layers, 7 authenticated WS RPC handlers, telemetry redaction, and project-deletion cleanup on a dirty branch.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Adversarial security audit of WS authorization scopes, zero-execution boundaries, telemetry non-leakage, and project-deletion cleanup.*
- **Integration Scope:** \`apps/server/src/persistence/Migrations.ts\`, \`apps/server/src/server.ts\`, \`apps/server/src/ws.ts\`, \`apps/server/src/observability/RpcInstrumentation.ts\`, \`apps/server/src/project/ProjectService.ts\`
- **Est. Peak Context:** ~140K tokens

\`\`\`text
Objective:
Merge \`Thread 8\`, \`Thread 9\`, \`Thread 10\`, and \`Thread 11\`, wire migration 139, server layers, 7 WS RPC handlers, telemetry redaction, and project-deletion cleanup, and verify server RPC behavior.

Context Discipline (Manifest-First):
- Ingest ONLY Handoff Manifests and \`git diff\` outputs from \`Thread 8\`, \`Thread 9\`, \`Thread 10\`, and \`Thread 11\`, plus the 5 wiring files listed in Integration Scope.

Tasks:
1. Preserve concurrent edits on \`feat/shared-composer-drafts\`, verify upstream reviews, and merge cleanly.
2. Register \`139_ExecutionPlans\` in \`Migrations.ts\`; provide \`ExecutionPlansRepository\`, \`ExecutionPlanRouting\`, and \`ExecutionPlansService\` in \`server.ts\`; wire all 7 \`executionPlans.*\` handlers and \`executionPlansV1: true\` in \`ws.ts\`; redact plan source/compiled JSON in \`RpcInstrumentation.ts\`; hook \`purgeForDeletedProject\` into \`ProjectService.delete\`.
3. Run scoped checks: \`pnpm --filter @t3tools/server exec vitest run src/persistence/ExecutionPlans.test.ts src/executionPlans/ src/auth/RpcAuthorization.test.ts src/project/ProjectService.deletion.test.ts --reporter=basic && pnpm --filter @t3tools/server typecheck\`.
4. Emit a condensed Subsystem Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY the Subsystem Handoff Manifest, combined subsystem diff (focusing on the 5 wiring files), and test results. Report authz bypasses, telemetry leaks, or regressions only (max 2 cycles).
\`\`\`

---

**Subsystem Integration 5: Web Controls, Entry Points & Route Shell Merge**
- **Depends On:** Completion and passing reviews of \`Subsystem Integration 4\`, \`Thread 16\`, \`Thread 17\`, \`Thread 18\`, \`Thread 19\`
- **Run Thread With:** \`astra-6.3 high\` — *Assembles \`ExecutionPlanPage.tsx\` and the lazy TanStack route \`_chat.execution-plans.tsx\` from completed, tested UI components.*
- **Review Subagent Model:** \`astra-6.3 high\` — *Standard subsystem integration review of route search validation, view-mode transitions, and full Preview interactivity.*
- **Integration Scope:** \`apps/web/src/components/executionPlan/ExecutionPlanPage.tsx\`, \`apps/web/src/routes/_chat.execution-plans.tsx\`, \`apps/web/src/routeTree.gen.ts\`, \`apps/web/src/components/executionPlan/ExecutionPlanPage.browser.test.tsx\`
- **Est. Peak Context:** ~135K tokens

\`\`\`text
Objective:
Merge \`Subsystem Integration 4\`, \`Thread 16\`, \`Thread 17\`, \`Thread 18\`, and \`Thread 19\`, assemble \`ExecutionPlanPage.tsx\` and \`/execution-plans\`, regenerate \`routeTree.gen.ts\`, and verify Preview page interactivity.

Context Discipline (Manifest-First):
- Ingest ONLY Handoff Manifests and \`git diff\` outputs from \`Subsystem Integration 4\`, \`Thread 16\`, \`Thread 17\`, \`Thread 18\`, and \`Thread 19\`, plus \`apps/web/src/routes/_chat.workflows.tsx\`.

Tasks:
1. Verify upstream reviews and merge cleanly.
2. Build \`ExecutionPlanPage.tsx\` wiring \`usePlanDraft\`, \`client-runtime\` atoms (debounced \`executionPlans.check\` on unique bindings, local-only degradation when \`!hasExecutionPlansCapability\`), and all Preview panels.
3. Create \`apps/web/src/routes/_chat.execution-plans.tsx\` (\`validateSearch\` for \`{ env?, project?, importToken?, prepared? }\`, consuming/stripping \`importToken\` once) and regenerate \`apps/web/src/routeTree.gen.ts\`.
4. Add \`ExecutionPlanPage.browser.test.tsx\` and run: \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/ --reporter=basic && pnpm --filter @t3tools/web typecheck\`.
5. Emit a condensed Subsystem Handoff Manifest (<=250 words).

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 high\` with NO inherited parent conversation history. Pass ONLY the Subsystem Handoff Manifest, combined subsystem diff (focusing on route/page assembly), and test results. Report concrete defects/regressions only (max 2 cycles).
\`\`\`

---

#### Section E: Final Integration & E2E Release Gate

**Final Thread: Full-System Integration, Reconciliation & E2E Verification**
- **Depends On:** Passing reviews of \`Subsystem Integration 2\`, \`Subsystem Integration 3\`, \`Subsystem Integration 5\`
- **Run Thread With:** \`astra-6.3 xhigh\` — *Final cross-subsystem reconciliation, workspace release gates, and end-to-end verification of security, policy, and non-execution invariants.*
- **Review Subagent Model:** \`astra-6.3 xhigh\` — *Mandatory fresh-context adversarial audit for cross-boundary regressions, authorization gaps, silent downgrades, and master-plan parity.*
- **Integration Surface:** \`apps/server/src/ws.executionPlans.test.ts\`, \`apps/web/src/components/executionPlan/ExecutionPlan.e2e.browser.test.tsx\`
- **Est. Peak Context:** ~145K tokens

\`\`\`text
Objective:
Reconcile \`Subsystem Integration 2\`, \`Subsystem Integration 3\`, and \`Subsystem Integration 5\`, verify full-system end-to-end Plan-to-Execution behavior against every Phase 1 master-plan requirement, and sign off for release without triggering runtime execution or git checkout mutations.

Context Discipline (Manifest-First):
- Ingest ONLY upstream Subsystem Handoff Manifests (\`Subsystem Integration 2\`, \`Subsystem Integration 3\`, \`Subsystem Integration 5\`), \`git diff --stat\`, and top-level wiring files (\`packages/contracts/src/index.ts\`, \`packages/shared/package.json\`, \`apps/server/src/server.ts\`, \`apps/server/src/ws.ts\`, \`apps/web/src/routes/_chat.execution-plans.tsx\`). Open implementation diffs ONLY for explicit conflicts or test failures.
- Filter all build, lint, and test outputs to summary + failing traces only. Target <=150K tokens; bail out cleanly at ~180K–200K.

Tasks:
1. Final Merge & Parity Check: Confirm concurrent edits on \`feat/shared-composer-drafts\` remain intact, verify upstream passing reviews, merge remaining branches, and resolve any export drift, RPC gaps, or missing GT i18n entries (\`docs/internals/14_i18n.md\`).
2. Author End-to-End Verification Tests (2 Owned Files):
   - \`apps/server/src/ws.executionPlans.test.ts\`: verify local and linked-environment (\`read-only\`, interactive, \`full-access\`) authz scopes across all 7 RPCs, \`prepare\` idempotency + stale-resolution rejection, fail-closed active-policy blocking of \`xhigh\` reviewer (zero silent downgrade/swap), zero runtime thread/worktree/outbox mutations, and retry-idempotent project-deletion cleanup.
   - \`apps/web/src/components/executionPlan/ExecutionPlan.e2e.browser.test.tsx\`: real app render (\`docs/internals/15_testing.md\`, disposable \`render\`, no sleeps) covering prompt generation + non-sending draft handoff, importing this exact 26-thread Section A–E golden plan from \`ProposedPlanCard\` into \`/execution-plans\` with zero raw text in URLs, cross-wave highlighting + conflict/policy-remap resolution, \`Prepare\` persistence + reload, and local-only fallback when \`executionPlansV1\` is absent.
3. End-to-End Verification:
   - \`pnpm --filter @t3tools/server exec vitest run src/ws.executionPlans.test.ts --reporter=basic\`
   - \`pnpm --filter @t3tools/web exec vitest run --project browser src/components/executionPlan/ExecutionPlan.e2e.browser.test.tsx --reporter=basic\`
   - \`pnpm typecheck && pnpm lint && pnpm test -- --reporter=basic\`
4. Final Integration Log: Output a concise release summary (<=300 words) covering merged streams, conflicts resolved, verification pass/fail counts, and Phase 2 scheduler handoff notes.

End-of-Cycle Review:
Spawn a fresh-context review subagent explicitly configured to run \`astra-6.3 xhigh\` with NO inherited parent conversation history. Pass ONLY: (1) Phase 1 master-plan acceptance criteria, (2) Final Integration Log + upstream Subsystem Handoff Manifests, (3) diffs of reconciliation edits and the 2 E2E test files, and (4) filtered E2E/build/lint output. Perform an adversarial audit for cross-boundary regressions, authz bypasses, silent downgrades, accidental execution/git/outbox side effects during Prepare, or missed requirements backed by concrete evidence only (max 2 fix cycles).
\`\`\``;
