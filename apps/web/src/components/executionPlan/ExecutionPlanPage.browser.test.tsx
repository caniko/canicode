import "~/index.css";
import {
  BUILTIN_MODEL_ROLES,
  DEFAULT_BUDGET,
  EnvironmentId,
  ExecutionPlanStaleResolutionError,
  type ExecutionPlansPrepareInput,
  PlanId,
  ProjectId,
  ProviderInstanceId,
  type RoutingContext,
} from "@t3tools/contracts";
import {
  compileExecutionPlan,
  generatePlanningPrompt,
  parsePlanDocument,
} from "@t3tools/shared/executionPlan";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Deferred, Effect, Exit, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { Route } from "../../routes/_chat.execution-plans";
import { consumePlanImport, stagePlanImport } from "./planImport";

const scope = { environmentId: EnvironmentId.make("local"), projectId: ProjectId.make("app") };
const instanceId = ProviderInstanceId.make("test");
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
const prompt = generatePlanningPrompt(planningPrompt);
const markdown = prompt.slice(prompt.indexOf("# Interface integration"));
const routing: RoutingContext = {
  catalog: ["small", "large"].map((model) => ({
    instanceId,
    model,
    optionDescriptors: [
      {
        id: "effort",
        type: "select",
        role: "reasoning",
        label: "Effort",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  })),
  defaults: BUILTIN_MODEL_ROLES.map((role) => ({ role, pin: [instanceId, "small", "high"] })),
  rolesRevision: 1,
  policySnapshot: null,
};
const allowed = Atom.make(true);
const context = Atom.make(
  AsyncResult.success({ environmentId: scope.environmentId, routing, planningPrompt }),
);
const readContext = vi.fn(() => context);
let capable = true;
let revision = 1;
function resolve(source: string) {
  const graph = parsePlanDocument(source, routing);
  const compiled = compileExecutionPlan(graph, {
    ...scope,
    rolesRevision: revision,
    policySnapshot: null,
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  return { graph, compiled: compiled.compiled };
}
const snapshot = {
  planId: PlanId.make("saved"),
  source: markdown,
  compiled: resolve(markdown).compiled,
  createdAt: "2026-01-01T00:00:00Z",
};
const saved = Atom.make(AsyncResult.success({ plan: snapshot }));
const list = Atom.make(
  AsyncResult.success({
    plans: [
      {
        ...scope,
        planId: snapshot.planId,
        title: snapshot.compiled.title,
        threadCount: 4,
        createdAt: snapshot.createdAt,
      },
    ],
    nextCursor: null,
  }),
);
function checkSource(_: unknown, { input }: { input: { source: string } }) {
  const { graph, compiled } = resolve(input.source);
  const bindings = compiled.threads.map(({ id, run, review }) => ({ threadId: id, run, review }));
  return Effect.succeed({
    graph,
    bindings,
    rolesRevision: revision,
    policySnapshot: null,
    diagnostics: [
      {
        severity: "warning",
        code: "policy",
        line: 2,
        column: 1,
        message: "Check project policy",
        fix: "Review policy",
      },
    ],
  });
}
const check = vi.fn(checkSource);
const prepare = vi.fn((_: unknown, { input }: { input: ExecutionPlansPrepareInput }) => {
  if (input.expectedRolesRevision !== revision)
    return Effect.fail(
      new ExecutionPlanStaleResolutionError({
        reason: "rolesRevision",
        detail: "Defaults changed",
      }),
    );
  const { compiled } = resolve(input.source);
  return Effect.succeed({
    plan: {
      planId: PlanId.make("saved"),
      source: input.source,
      compiled,
      createdAt: "2026-01-01T00:00:00Z",
    },
    diagnostics: [],
  });
});
const remove = vi.fn(() => Effect.succeed({ deleted: true }));

vi.mock("~/state/entities", () => ({
  useProjects: () => [
    { id: scope.projectId, environmentId: scope.environmentId, title: "App" },
    { id: ProjectId.make("other"), environmentId: scope.environmentId, title: "Other" },
  ],
  useServerConfigs: () =>
    new Map([[scope.environmentId, capable ? { executionPlansV1: true } : {}]]),
}));
vi.mock("~/state/session", () => ({
  useEnvironmentScope: () => true,
  usePreparedConnection: () => Option.some({}),
}));
vi.mock("~/hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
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
  contextQuery: () => readContext(),
  snapshotQuery: () => saved,
  snapshotsQuery: () => list,
  remove: { permissionAtom: () => allowed, run: () => remove() },
}));

function preview(available = true, project = "app", prepared?: string) {
  vi.clearAllMocks();
  revision = 1;
  capable = available;
  const token = stagePlanImport({ ...scope, origin: "chat", source: markdown });
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const previewRoute = createRoute({
    getParentRoute: () => chat,
    path: "/execution-plans",
    component: Route.options.component!,
    validateSearch: Route.options.validateSearch!,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([previewRoute])]),
    history: createMemoryHistory({
      initialEntries: [
        `/execution-plans?env=local&project=${project}&importToken=${token}${prepared ? `&prepared=${prepared}` : ""}`,
      ],
    }),
  });
  return { router, token };
}

const editor = page.getByRole("textbox", { name: "Plan Markdown" });
const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
const dialog = page.getByRole("dialog", { name: "Prepare plan?" });
const submit = dialog.getByRole("button", { name: "Prepare plan" });

it("consumes the import once, switches all views, edits the graph and remaps a shared role", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1440, 960);
  const { router, token } = preview();
  await using screen = await render(<RouterProvider router={router} />);
  await expect.element(editor).toHaveValue(markdown);
  await expect
    .poll(() => router.history.location.href)
    .toBe("/execution-plans?env=local&project=app");
  expect(consumePlanImport(token, scope)).toBeNull();
  await expect.element(button("Prepare plan")).toBeEnabled();
  await expect.element(button("Warnings: 1")).toBeVisible();
  await button("Canvas").click();
  await expect.element(editor).not.toBeInTheDocument();
  await button(/T1.*Implement the interface/).click();
  await page.getByRole("textbox", { name: "Title" }).fill("Implement parser");
  await button("Apply changes").click();
  const changed = button(/T1.*Implement parser/);
  await expect.element(changed).toBeVisible();
  await button("Source").click();
  await expect.element(changed).not.toBeInTheDocument();
  const edited = markdown.replace(
    "Thread 1: Implement the interface",
    "Thread 1: Implement parser",
  );
  await expect.element(editor).toHaveValue(edited);
  await button("Split").click();
  await expect.element(changed).toBeVisible();
  await expect.element(button("Prepare plan")).toBeEnabled();
  await expect.element(button("Warnings: 1")).not.toBeInTheDocument();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  await page.viewport(390, 844);
  await expect.element(changed).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  await page.viewport(1440, 960);
  expect(check).toHaveBeenCalledTimes(1);
  await screen.getByText("Model roles", { exact: true }).click();
  await page.getByRole("combobox", { name: "Provider and model for integrator" }).click();
  await page.getByRole("option", { name: "test / large" }).click();
  await expect.element(button("Prepare plan")).toBeEnabled();
  expect(check).toHaveBeenCalledTimes(2);
  const source = (editor.element() as HTMLTextAreaElement).value;
  expect(
    parsePlanDocument(source, routing)
      .document.threads.filter((t) => t.runModel?.[1] === "large")
      .map((t) => t.id),
  ).toEqual(["SI1", "FINAL"]);
  await changed.click();
  await page.getByRole("textbox", { name: "Title" }).fill("Finish parser");
  await button("Apply changes").click();
  await expect.element(button(/T1.*Finish parser/)).toBeVisible();
  await page
    .getByRole("group", { name: "integrator" })
    .getByRole("button", { name: "Reset" })
    .click();
  await expect.element(editor).toHaveValue(edited.replace("Implement parser", "Finish parser"));
});

it("keeps a pending binding check across prose edits and confirms the latest source", async () => {
  const gate = Deferred.makeUnsafe<void>();
  check.mockImplementationOnce((...args) =>
    Effect.andThen(Deferred.await(gate), checkSource(...args)),
  );
  const { router } = preview();
  await using _screen = await render(<RouterProvider router={router} />);
  await expect.poll(() => check.mock.calls.length).toBe(1);
  const edited = markdown.replace(
    "Thread 1: Implement the interface",
    "Thread 1: Implement the parser",
  );
  await editor.fill(edited);
  await expect.element(button(/T1.*Implement the parser/)).toBeVisible();
  await expect.element(button("Prepare plan")).toBeDisabled();
  await act(async () => {
    Deferred.doneUnsafe(gate, Exit.succeed(undefined));
  });
  await button("Prepare plan").click();
  await expect.element(dialog.getByText(/T1.*Implement the parser/)).toBeVisible();
  await submit.click();
  await expect.poll(() => router.state.location.search.prepared).toBe("saved");
  expect(prepare.mock.calls[0]?.[1].input.source).toBe(edited);
  expect(check).toHaveBeenCalledOnce();
});

it("checks stable bindings while prose edits keep arriving before dispatch", async () => {
  const { router } = preview();
  await using _screen = await render(<RouterProvider router={router} />);
  await expect.element(button(/T1.*Implement the interface/)).toBeVisible();
  for (let i = 1; i <= 5; i++) {
    await editor.fill(markdown.replace("Thread 1: Implement the interface", `Thread 1: Task ${i}`));
    await expect.element(button(new RegExp(`T1.*Task ${i}`))).toBeVisible();
  }
  expect(check).toHaveBeenCalledOnce();
  await expect.element(button("Prepare plan")).toBeEnabled();
});

it("resets only the threads still owned by a role after a same-pin reassignment", async () => {
  const { router } = preview();
  await using screen = await render(<RouterProvider router={router} />);
  await expect.element(button("Prepare plan")).toBeEnabled();
  await screen.getByText("Model roles", { exact: true }).click();
  async function mapToLarge(role: string) {
    await page.getByRole("combobox", { name: `Provider and model for ${role}` }).click();
    await page.getByRole("option", { name: "test / large" }).click();
    await expect.element(button("Prepare plan")).toBeEnabled();
  }
  await mapToLarge("integrator");
  const field = editor.element() as HTMLTextAreaElement;
  const pin = '@integrator ["test","large","high"]';
  const start = field.value.indexOf(pin);
  field.focus();
  field.setSelectionRange(start, start + pin.length);
  await userEvent.keyboard("@worker_standard");
  await expect.element(button("Prepare plan")).toBeEnabled();
  await mapToLarge("worker_standard");
  await page
    .getByRole("group", { name: "integrator" })
    .getByRole("button", { name: "Reset" })
    .click();
  await expect.element(button("Prepare plan")).toBeEnabled();
  expect(
    parsePlanDocument(field.value, routing)
      .document.threads.filter((thread) => thread.runModel?.[1] === "large")
      .map((thread) => thread.id),
  ).toEqual(["T1", "SI1"]);
});

it("does not claim explicit pins in replacement Markdown as editor overrides", async () => {
  const { router } = preview();
  await using screen = await render(<RouterProvider router={router} />);
  await expect.element(button("Prepare plan")).toBeEnabled();
  await screen.getByText("Model roles", { exact: true }).click();
  await page.getByRole("combobox", { name: "Provider and model for integrator" }).click();
  await page.getByRole("option", { name: "test / large" }).click();
  const reset = page
    .getByRole("group", { name: "integrator" })
    .getByRole("button", { name: "Reset" });
  await expect.element(reset).toBeEnabled();
  const pinned = (editor.element() as HTMLTextAreaElement).value;
  await editor.fill("");
  await editor.fill(pinned.replace("# Interface integration", "# Another plan"));
  await expect.element(button("Prepare plan")).toBeEnabled();
  await expect.element(reset).toBeDisabled();
});

it("keeps the requested snapshot open when replacing the import URL", async () => {
  const { router, token } = preview(true, "app", "saved");
  await using _screen = await render(<RouterProvider router={router} />);
  await expect.element(editor).toHaveValue(markdown);
  await expect
    .poll(() => router.history.location.search)
    .toBe("?env=local&project=app&prepared=saved");
  await expect.element(page.getByText("Read-only snapshot")).toBeVisible();
  expect(consumePlanImport(token, scope)).toBeNull();
  expect(router.history.length).toBe(1);
  await button("Close snapshot").click();
  await expect.element(page.getByText("Read-only snapshot")).not.toBeInTheDocument();
  await expect.element(editor).toHaveValue(markdown);
});

it("strips a token even when the project is unavailable and isolates other drafts", async () => {
  const { router } = preview(false, "deleted", "saved");
  await using _screen = await render(<RouterProvider router={router} />);
  await expect
    .poll(() => router.history.location.search)
    .toBe("?env=local&project=deleted&prepared=saved");
  await expect.element(editor).not.toBeInTheDocument();
  await page.getByRole("combobox", { name: "Project and environment" }).click();
  await page.getByRole("option", { name: "App · local" }).click();
  await expect.element(editor).toHaveValue("");
});

it("strips a replayed import token without overwriting subsequent edits", async () => {
  const { router, token } = preview(false);
  await using _screen = await render(<RouterProvider router={router} />);
  await expect.element(editor).toHaveValue(markdown);
  await expect.poll(() => router.history.location.search).toBe("?env=local&project=app");
  await editor.fill("# Keep my edit");
  await act(async () => {
    await router.navigate({
      to: "/execution-plans",
      search: { env: "local", project: "app", importToken: token },
    });
  });
  await expect.element(page.getByText(/This plan import expired/)).toBeVisible();
  await expect.poll(() => router.history.location.search).toBe("?env=local&project=app");
  await expect.element(editor).toHaveValue("# Keep my edit");
});

it("ignores stale preparation results after importing a new draft in the same project", async () => {
  const gate = Deferred.makeUnsafe<void>();
  const { router } = preview();
  await using _screen = await render(<RouterProvider router={router} />);
  await button("Prepare plan").click();
  prepare.mockReturnValueOnce(
    Effect.andThen(
      Deferred.await(gate),
      Effect.fail(
        new ExecutionPlanStaleResolutionError({ reason: "rolesRevision", detail: "Old draft" }),
      ),
    ),
  );
  await submit.click();
  await expect.element(dialog.getByRole("button", { name: "Preparing…" })).toBeDisabled();
  const source = markdown.replace("# Interface integration", "# Replacement");
  const importToken = stagePlanImport({ ...scope, origin: "chat", source });
  await act(async () => {
    await router.navigate({
      to: "/execution-plans",
      search: { env: "local", project: "app", importToken },
    });
  });
  await expect.element(editor).toHaveValue(source);
  await act(async () => {
    Deferred.doneUnsafe(gate, Exit.succeed(undefined));
  });
  await button("Prepare plan").click();
  await expect.element(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => router.state.location.search.prepared).toBe("saved");
  expect(prepare.mock.calls[1]?.[1].input.source).toBe(source);
});

it("requires confirmation and a fresh check and explicit reconfirmation after stale resolution", async () => {
  const { router } = preview();
  await using _screen = await render(<RouterProvider router={router} />);
  await button("Prepare plan").click();
  await expect.element(submit).toBeEnabled();
  expect(prepare).not.toHaveBeenCalled();
  revision++;
  await submit.click();
  await expect.element(dialog.getByText("Defaults changed")).toBeVisible();
  await expect.element(submit).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await button("Prepare plan").click();
  await expect.element(submit).toBeEnabled();
  expect(check).toHaveBeenCalledTimes(2);
  expect(prepare).toHaveBeenCalledTimes(1);
  await submit.click();
  await expect.poll(() => router.state.location.search.prepared).toBe("saved");
  expect(prepare.mock.calls[1]?.[1].input).toMatchObject({
    expectedRolesRevision: 2,
    source: markdown,
    projectId: scope.projectId,
  });
  await expect.element(page.getByText("Read-only snapshot")).toBeVisible();
  await button("Close snapshot").click();
  await button("Saved plans").click();
  await expect.element(page.getByText("4 waves")).toBeVisible();
  await editor.fill("# Different draft");
  await button("Clone to draft").click();
  await expect.element(editor).toHaveValue(markdown);
});

it("does not leave the current project when a previous snapshot deletion completes", async () => {
  const { router } = preview();
  await using _screen = await render(<RouterProvider router={router} />);
  await expect.element(editor).toHaveValue(markdown);
  await button("Saved plans").click();
  await button("Inspect").click();
  await expect.element(page.getByText("Read-only snapshot")).toBeVisible();
  using _confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const pending = Deferred.makeUnsafe<{ deleted: boolean }>();
  remove.mockReturnValueOnce(Deferred.await(pending));
  await button("Delete").click();
  expect(remove).toHaveBeenCalledOnce();
  await page.getByRole("combobox", { name: "Project and environment" }).click();
  await page.getByRole("option", { name: "Other · local" }).click();
  await expect.element(editor).toHaveValue("");
  await editor.fill("# Other draft");
  await act(async () => {
    Deferred.doneUnsafe(pending, Exit.succeed({ deleted: true }));
  });
  await expect.element(button("Saved plans")).toBeVisible();
  expect(router.history.location.search).toBe("?env=local&project=other");
  await expect.element(editor).toHaveValue("# Other draft");
});

it("keeps editing and rendering locally without querying an unsupported server", async () => {
  const { router } = preview(false);
  await using _screen = await render(<RouterProvider router={router} />);
  await expect.element(page.getByText(/Local preview only/)).toBeVisible();
  await expect.element(editor).toHaveValue(markdown);
  await editor.fill(
    markdown.replace("Thread 1: Implement the interface", "Thread 1: Local change"),
  );
  await expect.element(button(/T1.*Local change/)).toBeVisible();
  await expect.element(button("Prepare plan")).toBeDisabled();
  expect(readContext).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
});
