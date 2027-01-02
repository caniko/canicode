import {
  type CatalogModel,
  DEFAULT_BUDGET,
  ModelRoleId,
  type Pin,
  PlanDocument,
  PlanThreadId,
  ProviderInstanceId,
  type RoutingContext,
  ThreadNode,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { inferRoleFromThread, resolveRoutes } from "./roles.ts";

const omp = ProviderInstanceId.make("ohmypi");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const astra = "openai-codex/gpt-6.3-astra";
const worker = ModelRoleId.make("worker_standard");
const reviewer = ModelRoleId.make("reviewer_adversarial");
const thread = ThreadNode.make({
  id: PlanThreadId.make("T1"),
  displayLabel: "Thread 1",
  title: "Implement routes",
  kind: "micro",
  section: "C",
  dependsOn: [],
  ownedFiles: [],
  readOnlyRefs: [],
  estPeakContext: 1000,
  declaredWave: null,
  runRole: worker,
  reviewRole: reviewer,
  runWhy: "  Keep **this**.\n",
  reviewWhy: "Review:\n  exact wording  ",
  reviewFresh: true,
  prompt: "Run at high.\n## End-of-Cycle Review\nSpawn a fresh reviewer using `astra-6.3 xhigh`.",
  reviewHint: { raw: "astra-6.3 xhigh", effort: "xhigh" },
});

function plan(threads: readonly ThreadNode[], roles: PlanDocument["roles"] = []) {
  const span = { start: 0, end: 1, line: 1 };
  return PlanDocument.make({
    title: "Routing",
    budget: DEFAULT_BUDGET,
    roles,
    threads,
    sourceMap: {
      sectionA: span,
      threads: threads.map(() => ({
        section: span,
        header: span,
        metadata: { ...span, line: 3 },
        prompt: { ...span, line: 8 },
        fields: {},
      })),
    },
  });
}

function select(id: string, ...choices: string[]) {
  return {
    type: "select" as const,
    id,
    label: id,
    options: choices.map((id) => ({ id, label: id })),
  };
}

const catalog: readonly CatalogModel[] = [
  {
    instanceId: omp,
    model: astra,
    optionDescriptors: [select("thinking", "high", "xhigh", "auto")],
  },
  { instanceId: claude, model: "opus", optionDescriptors: [select("effort", "high", "xhigh")] },
  {
    instanceId: codex,
    model: "astra",
    optionDescriptors: [
      select("reasoningEffort", "high", "xhigh"),
      { type: "boolean", id: "fastMode", label: "Fast" },
    ],
    defaultOptions: [{ id: "fastMode", value: true }],
  },
];
const context: RoutingContext = {
  catalog,
  defaults: [
    { role: worker, pin: [codex, "astra", "high"] },
    { role: reviewer, pin: [omp, astra, "xhigh"] },
  ],
  rolesRevision: 1,
  policySnapshot: null,
};

it("infers roles before parsing both IDs, without replacing explicit roles", () => {
  const runHint = { raw: "astra high", effort: "high" };
  const reviewHint = { raw: "astra xhigh", effort: "xhigh" };
  const input = { kind: "micro" as const, runHint, reviewHint };
  expect(inferRoleFromThread(input, "run")).toBe("worker_standard");
  expect(inferRoleFromThread({ ...input, runHint: reviewHint }, "run")).toBe("worker_complex");
  expect(inferRoleFromThread(input, "review")).toBe("reviewer_adversarial");
  expect(inferRoleFromThread({ kind: "contract" }, "run")).toBe("contract_architect");
  expect(inferRoleFromThread({ kind: "merge" }, "run")).toBe("integrator");
  expect(inferRoleFromThread({ kind: "gate" }, "run")).toBe("integrator");
  expect(inferRoleFromThread({ kind: "gate" }, "review")).toBe("reviewer_standard");
  expect(inferRoleFromThread({ ...input, reviewRole: ModelRoleId.make("audit") }, "review")).toBe(
    "audit",
  );
});

it("chooses each side independently, preserving exact slugs, efforts and rationale", () => {
  const second = { ...thread, id: PlanThreadId.make("T2") };
  const document = plan(
    [{ ...thread, runModel: [omp, astra, "xhigh"] }, second],
    [
      { role: worker, pin: [claude, "opus", "high"] },
      { role: reviewer, pin: [claude, "opus", "xhigh"] },
    ],
  );
  const { routes, diagnostics } = resolveRoutes(document, context);
  expect(diagnostics).toEqual([]);
  expect(routes.get(thread.id)).toEqual({
    run: {
      role: worker,
      source: "thread",
      selection: { instanceId: omp, model: astra, options: [{ id: "thinking", value: "xhigh" }] },
      effort: "xhigh",
      freshContext: true,
    },
    review: {
      role: reviewer,
      source: "plan",
      selection: { instanceId: claude, model: "opus", options: [{ id: "effort", value: "xhigh" }] },
      effort: "xhigh",
      freshContext: true,
    },
    runWhy: thread.runWhy,
    reviewWhy: thread.reviewWhy,
  });
  expect(routes.get(second.id)?.run).toMatchObject({
    source: "plan",
    selection: { model: "opus" },
  });
});

it("uses workspace pins before the project model, replacing only its effort with the role preference", () => {
  const projectDefault = {
    instanceId: codex,
    model: "astra",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "retiredOption", value: true },
    ],
  };
  const { routes, diagnostics } = resolveRoutes(plan([thread]), {
    ...context,
    defaults: [{ role: worker, pin: [claude, "opus", "high"] }],
    projectDefault,
  });
  expect(diagnostics).toEqual([]);
  const route = routes.get(thread.id);
  expect(route?.run).toMatchObject({ source: "workspace", selection: { instanceId: claude } });
  expect(route?.review.selection.options).toEqual([
    { id: "fastMode", value: true },
    { id: "reasoningEffort", value: "xhigh" },
  ]);
});

it("does not alias slugs, change instances or downgrade a pin to a plan or workspace choice", () => {
  const pins: readonly Pin[] = [
    [omp, astra, "xhigh"],
    [codex, "opus", "high"],
    [omp, "small", "xhigh"],
  ];
  const document = plan(
    pins.map((runModel, i) => ({ ...thread, id: PlanThreadId.make(`T${i + 1}`), runModel })),
    [{ role: worker, pin: [claude, "opus", "high"] }],
  );
  const { routes, diagnostics } = resolveRoutes(document, {
    ...context,
    catalog: [
      ...catalog.filter((model) => model.instanceId !== omp),
      {
        instanceId: omp,
        model: "openai/gpt-6.3-astra",
        optionDescriptors: [select("thinking", "xhigh")],
      },
      { instanceId: omp, model: "small", optionDescriptors: [select("thinking", "high")] },
    ],
    defaults: [{ role: reviewer, pin: [claude, "opus", "xhigh"] }],
  });
  expect(routes.size).toBe(0);
  expect(diagnostics).toMatchObject([
    { threadId: "T1", severity: "error", code: "role" },
    { threadId: "T2", severity: "error", code: "role" },
    { threadId: "T3", severity: "error", code: "effort" },
  ]);
});

it.each(["low", "medium", "high", "xhigh"])("preserves an unpinned %s review request", (effort) => {
  const tiers = ["low", "medium", "high", "xhigh"];
  const node = {
    ...thread,
    reviewRole: ModelRoleId.make("reviewer_standard"),
    reviewHint: { raw: `astra-6.3 ${effort}`, effort },
    prompt: "Review the implementation.",
  };
  const { routes, diagnostics } = resolveRoutes(plan([node]), {
    ...context,
    defaults: [],
    projectDefault: { instanceId: omp, model: astra },
    catalog: [
      {
        instanceId: omp,
        model: astra,
        optionDescriptors: [select("thinking", ...tiers)],
        reviewEfforts: tiers,
      },
    ],
  });
  expect(diagnostics).toEqual([]);
  expect(routes.get(thread.id)?.review.selection.options).toEqual([
    { id: "thinking", value: effort },
  ]);
});

it("blocks a project model that cannot supply the preferred review effort", () => {
  const { routes, diagnostics } = resolveRoutes(plan([thread]), {
    ...context,
    defaults: [],
    projectDefault: { instanceId: omp, model: astra },
    catalog: [{ instanceId: omp, model: astra, optionDescriptors: [select("thinking", "high")] }],
  });
  expect(routes.size).toBe(0);
  expect(diagnostics).toMatchObject([{ code: "effort", severity: "error", field: "reviewModel" }]);
});

it("blocks a workspace pin that would silently lower the requested review tier", () => {
  const { routes, diagnostics } = resolveRoutes(plan([thread]), {
    ...context,
    catalog: [
      ...catalog,
      { instanceId: omp, model: "small", optionDescriptors: [select("thinking", "high")] },
    ],
    defaults: [
      { role: worker, pin: [codex, "astra", "high"] },
      { role: reviewer, pin: [omp, "small", "high"] },
    ],
  });
  expect(routes.size).toBe(0);
  expect(diagnostics).toMatchObject([{ code: "effort", severity: "error", field: "reviewModel" }]);
});

it("uses the advertised reasoning control rather than an identically tiered mode", () => {
  const { routes, diagnostics } = resolveRoutes(plan([thread]), {
    ...context,
    catalog: [
      ...catalog.filter((model) => model.instanceId !== omp),
      {
        instanceId: omp,
        model: astra,
        optionDescriptors: [
          { ...select("thinking", "xhigh"), role: "mode" },
          { ...select("thought_level", "xhigh"), role: "reasoning" },
        ],
      },
    ],
  });
  expect(diagnostics).toEqual([]);
  expect(routes.get(thread.id)?.review.selection.options).toEqual([
    { id: "thought_level", value: "xhigh" },
  ]);
});

it("blocks even an advertised auto choice under required policy", () => {
  const document = plan([{ ...thread, runModel: [omp, astra, "auto"] }]);
  expect(resolveRoutes(document, context).routes.get(thread.id)?.run.effort).toBe("auto");
  const { routes, diagnostics } = resolveRoutes(document, { ...context, policyRequired: true });
  expect(routes.size).toBe(0);
  expect(diagnostics).toMatchObject([{ code: "effort", severity: "error", field: "runModel" }]);
});

it("rejects custom role reuse across threads and built-ins on the wrong side", () => {
  const role = ModelRoleId.make("audit");
  const document = plan(
    [
      { ...thread, runRole: role },
      { ...thread, id: PlanThreadId.make("T2"), runRole: reviewer, reviewRole: role },
    ],
    [{ role, pin: [omp, astra, "xhigh"] }],
  );
  const { diagnostics } = resolveRoutes(document, context);
  expect(diagnostics).toMatchObject([
    { code: "role", severity: "error", threadId: "T2", field: "runRole" },
    { code: "role", severity: "error", threadId: "T2", field: "reviewRole" },
  ]);
});

it("blocks non-fresh review and a header/prompt tier mismatch at their own locations", () => {
  const document = plan([
    {
      ...thread,
      reviewFresh: false,
      prompt:
        "Run at xhigh.\nEnd-of-Cycle Review: Do not inherit `astra-6.3 xhigh` from the worker. Use `astra-6.3 high`.",
    },
  ]);
  const { routes, diagnostics } = resolveRoutes(document, context);
  expect(routes.size).toBe(0);
  expect(diagnostics).toMatchObject([
    { severity: "error", code: "fresh", field: "reviewFresh", line: 3 },
    { severity: "error", code: "role", field: "prompt", line: 8 },
  ]);
});

it("checks nested review instructions but excludes sibling sections and negated examples", () => {
  const nested = "## End-of-Cycle Review\n### Review Subagent Model: `astra-6.3 high`";
  const second = {
    ...thread,
    id: PlanThreadId.make("T2"),
    prompt:
      "## End-of-Cycle Review\nDo not use `astra-6.3 high`. Use xhigh.\n## Handoff\nUse `astra-6.3 high`.",
  };
  const { routes, diagnostics } = resolveRoutes(
    plan([{ ...thread, prompt: nested }, second]),
    context,
  );
  expect([...routes.keys()]).toEqual([second.id]);
  expect(diagnostics).toMatchObject([{ code: "role", severity: "error", threadId: thread.id }]);
});
