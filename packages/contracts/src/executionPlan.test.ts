import * as Schema from "effect/Schema";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import type { ThreadId } from "./baseSchemas.ts";
import {
  BudgetConfig,
  BUILTIN_MODEL_ROLES,
  CompiledExecutionPlan,
  DEFAULT_BUDGET,
  ModelRoleAssignment,
  ModelRoleId,
  Pin,
  PlanThreadId,
  SourceSpan,
} from "./executionPlan.ts";
import {
  ExecutionPlanStaleResolutionError,
  ExecutionPlansCheckResult,
  ExecutionPlansListInput,
  ExecutionPlansListResult,
  ExecutionPlansPrepareInput,
  ExecutionPlansPrepareResult,
  ExecutionPlansSetDefaultsInput,
} from "./executionPlanRpc.ts";
import type { ModelSelection } from "./modelSelection.ts";

const decodePin = Schema.decodeUnknownSync(Pin);
const isSourceSpan = Schema.is(SourceSpan);
const decodeCheck = Schema.decodeUnknownSync(ExecutionPlansCheckResult);
const encodeCheck = Schema.encodeSync(ExecutionPlansCheckResult);
const decodePrepared = Schema.decodeUnknownSync(ExecutionPlansPrepareResult);
const encodePrepared = Schema.encodeSync(ExecutionPlansPrepareResult);
const encodeStale = Schema.encodeSync(ExecutionPlanStaleResolutionError);
const decodeStale = Schema.decodeSync(ExecutionPlanStaleResolutionError);

const pin = ["ohmypi", "openai-codex/gpt-6.3-astra", "xhigh"] as const;
const run = {
  role: "contract_architect",
  source: "workspace",
  selection: {
    instanceId: pin[0],
    model: pin[1],
    options: [{ id: "thinking", value: pin[2] }],
  },
  effort: pin[2],
  freshContext: true,
};
const review = { ...run, role: "reviewer_adversarial", source: "thread" };
const thread = {
  id: "T0",
  displayLabel: "Thread 0",
  title: "Freeze contracts",
  kind: "contract",
  section: "B",
  dependsOn: [],
  ownedFiles: ["contracts.ts"],
  readOnlyRefs: ["model.ts"],
  estPeakContext: 150000,
  runWhy: "Define the IR",
  reviewWhy: "Check the wire format",
  prompt: "  Preserve source whitespace.\n",
};
const analysis = {
  edges: [],
  waves: [["T0"]],
  criticalPath: ["T0"],
  maxParallelism: 1,
  initialFrontier: ["T0"],
};
const reviewPolicy = {
  freshContext: true,
  inputs: ["acceptance", "ownedDiff", "testOutput"],
  maxPasses: 1,
  maxFixCycles: 2,
};
const compiled = {
  version: 1,
  environmentId: "local",
  projectId: "contracts",
  title: "Plan",
  budget: DEFAULT_BUDGET,
  threads: [{ ...thread, run, review }],
  ...analysis,
  reviewPolicy,
  handoffMaxWords: 250,
  rolesRevision: 0,
  policySnapshot: null,
};

describe("plan identifiers and routing", () => {
  it("keeps canonical local IDs distinct from runtime IDs", () => {
    expectTypeOf<PlanThreadId>().not.toMatchTypeOf<ThreadId>();
    expectTypeOf<ThreadId>().not.toMatchTypeOf<PlanThreadId>();
    const decode = Schema.decodeUnknownSync(PlanThreadId);
    for (const id of ["T0", "T1", "T999999999", "SI1", "SI99999", "FINAL"]) {
      expect(decode(id)).toBe(id);
    }
    for (const id of [
      "T",
      "T00",
      "T01",
      "T1000000000",
      "SI0",
      "SI01",
      "SI100000",
      "final",
      " T1",
      "T1\n",
    ]) {
      expect(() => decode(id)).toThrow();
    }
  });

  it("allows custom roles but rejects reserved keys and noncanonical spellings", () => {
    const decode = Schema.decodeUnknownSync(ModelRoleId);
    for (const id of [...BUILTIN_MODEL_ROLES, "a", "a0_", "z".repeat(64)]) {
      expect(decode(id)).toBe(id);
    }
    for (const id of [
      "",
      "_a",
      "0a",
      "A",
      "a-b",
      "a ",
      "z".repeat(65),
      "__proto__",
      "proto",
      "constructor",
      "prototype",
    ]) {
      expect(() => decode(id)).toThrow();
    }
  });

  it("requires a complete pin and uses the existing model selection codec", () => {
    expectTypeOf<Pin>().toEqualTypeOf<readonly [ModelSelection["instanceId"], string, string]>();
    expect(decodePin(pin)).toEqual(pin);
    for (const invalid of [pin.slice(0, 2), [...pin, "extra"], [pin[0], pin[1], " "]]) {
      expect(() => decodePin(invalid)).toThrow();
    }
    const decode = Schema.decodeUnknownSync(ModelRoleAssignment);
    const legacy = { provider: pin[0], model: pin[1], options: { thinking: pin[2] } };
    expect(decode({ ...run, selection: legacy })).toEqual(run);
    expect(() => decode({ ...review, freshContext: false })).toThrow();
  });
});

it("enforces token ordering, allowing only the ceiling to equal the window", () => {
  const decode = Schema.decodeUnknownSync(BudgetConfig);
  expect(DEFAULT_BUDGET).toEqual({
    window: 272000,
    ceiling: 258000,
    target: 150000,
    handoff: 180000,
    stop: 200000,
  });
  const tight = { target: 1, handoff: 2, stop: 3, ceiling: 4, window: 4 };
  expect(decode(tight)).toEqual(tight);
  for (const invalid of [
    { target: 0 },
    { target: 2 },
    { handoff: 3 },
    { stop: 4 },
    { window: 3 },
    { target: 0.5 },
  ]) {
    expect(() => decode({ ...tight, ...invalid })).toThrow();
  }
});

it("checks source spans and preserves author hints, pins and diagnostics before compilation", () => {
  const span = { start: 0, end: 2, line: 1 };
  expect(isSourceSpan({ ...span, start: 3 })).toBe(false);
  expect(isSourceSpan({ ...span, line: 0 })).toBe(false);
  const node = {
    ...thread,
    declaredWave: null,
    runRole: run.role,
    reviewRole: review.role,
    runHint: { raw: "  architect", role: run.role },
    reviewModel: pin,
    reviewFresh: false,
  };
  const sourceMap = {
    sectionA: span,
    threads: [
      { section: span, header: span, metadata: span, prompt: span, fields: { reviewFresh: span } },
    ],
  };
  const result = {
    graph: {
      document: { title: "Plan", budget: DEFAULT_BUDGET, roles: [], threads: [node], sourceMap },
      analysis,
    },
    diagnostics: [
      {
        code: "fresh",
        severity: "error",
        threadId: "T0",
        field: "reviewFresh",
        line: 1,
        column: 1,
        message: "Review requires a fresh context.",
        fix: "Set reviewFresh to true.",
      },
    ],
    rolesRevision: 0,
    policySnapshot: null,
    bindings: [],
  };
  expect(encodeCheck(decodeCheck(result))).toEqual(result);
});

it("round-trips the prepared payload without weakening version 1 review limits", () => {
  const plan = { planId: "p1", createdAt: "2026-01-01T00:00:00Z", source: "# Plan\n", compiled };
  const result = { plan, diagnostics: [] };
  expect(encodePrepared(decodePrepared(result))).toEqual(result);
  const decode = Schema.decodeUnknownSync(CompiledExecutionPlan);
  for (const change of [
    { freshContext: false },
    { inputs: ["ownedDiff", "acceptance", "testOutput"] },
    { inputs: ["acceptance", "ownedDiff"] },
    { inputs: [...reviewPolicy.inputs, "history"] },
    { maxPasses: 2 },
    { maxFixCycles: 3 },
  ]) {
    expect(() => decode({ ...compiled, reviewPolicy: { ...reviewPolicy, ...change } })).toThrow();
  }
  expect(() => decode({ ...compiled, version: 2 })).toThrow();
  expect(() => decode({ ...compiled, handoffMaxWords: 251 })).toThrow();
});

it("resolves compiled references to unique threads regardless of declaration order", () => {
  const decode = Schema.decodeUnknownSync(CompiledExecutionPlan);
  const root = { ...thread, run, review };
  const worker = { ...root, id: "T1", kind: "micro", section: "C", dependsOn: ["T0"] };
  const plan = {
    ...compiled,
    threads: [worker, root],
    edges: [{ from: "T0", to: "T1" }],
    waves: [["T0"], ["T1"]],
    criticalPath: ["T0", "T1"],
  };
  expect(decode(plan)).toEqual(plan);
  for (const change of [
    { threads: [] },
    { threads: [root, root] },
    { threads: [{ ...root, dependsOn: ["T1"] }] },
    { edges: [{ from: "T1", to: "T0" }] },
    { edges: [{ from: "T0", to: "T1" }] },
    { waves: [["T0"], ["T1"]] },
    { criticalPath: ["T0", "T1"] },
    { initialFrontier: ["T1"] },
  ]) {
    expect(() => decode({ ...compiled, ...change })).toThrow();
  }
});

it("rejects conflicting bindings for a single thread at check and prepare boundaries", () => {
  const first = { threadId: "T0", run, review };
  const second = { threadId: "T1", run: review, review };
  const check = {
    graph: null,
    diagnostics: [],
    rolesRevision: 0,
    policySnapshot: null,
    bindings: [first, second],
  };
  const decodeCheck = Schema.decodeUnknownSync(ExecutionPlansCheckResult);
  const prepare = {
    projectId: "contracts",
    source: "# Plan\n",
    requestId: "r1",
    expectedRolesRevision: 0,
    expectedPolicySnapshot: null,
    expectedBindings: decodeCheck(check).bindings,
  };
  const decodePrepare = Schema.decodeUnknownSync(ExecutionPlansPrepareInput);
  expect(decodePrepare(prepare).expectedBindings).toEqual(check.bindings);
  const conflict = [first, { ...second, threadId: "T0" }];
  expect(() => decodeCheck({ ...check, bindings: conflict })).toThrow();
  expect(() => decodePrepare({ ...prepare, expectedBindings: conflict })).toThrow();
});

it("requires all prepare preconditions, including an explicit null policy snapshot", () => {
  const prepare = {
    projectId: "contracts",
    source: "# Plan\n",
    requestId: "r1",
    expectedRolesRevision: 0,
    expectedPolicySnapshot: null,
    expectedBindings: [{ threadId: "T0", run, review }],
  };
  const decode = Schema.decodeUnknownSync(ExecutionPlansPrepareInput);
  expect(decode(prepare)).toEqual(prepare);
  for (const key of [
    "requestId",
    "expectedRolesRevision",
    "expectedPolicySnapshot",
    "expectedBindings",
  ] as const) {
    const { [key]: _, ...missing } = prepare;
    expect(() => decode(missing)).toThrow();
  }
  const stale = new ExecutionPlanStaleResolutionError({
    reason: "bindings",
    detail: "Model changed",
  });
  expect(decodeStale(encodeStale(stale))).toMatchObject({
    _tag: "ExecutionPlanStaleResolutionError",
    reason: "bindings",
  });
});

it("rejects blind defaults writes and ambiguous role pins", () => {
  const decode = Schema.decodeUnknownSync(ExecutionPlansSetDefaultsInput);
  const entry = { role: run.role, pin };
  const input = { projectId: "contracts", defaults: [entry] };
  expect(() => decode(input)).toThrow();
  const update = { ...input, expectedRevision: 0 };
  expect(decode(update)).toEqual(update);
  expect(() => decode({ ...update, defaults: [entry, entry] })).toThrow();
  expect(() => decode({ ...update, defaults: [{ role: "constructor", pin }] })).toThrow();
});

it("caps both requested and returned pages at 25 plans", () => {
  const decode = Schema.decodeUnknownSync(ExecutionPlansListInput);
  const page = { projectId: "contracts", cursor: "next", limit: 25 };
  expect(decode(page)).toEqual(page);
  for (const limit of [0, 1.5, 26]) expect(() => decode({ ...page, limit })).toThrow();
  const plans = Array.from({ length: 26 }, (_, index) => ({
    planId: `p${index}`,
    projectId: "contracts",
    environmentId: "local",
    createdAt: "2026-01-01T00:00:00Z",
    title: "Plan",
    threadCount: 1,
  }));
  const list = Schema.decodeUnknownSync(ExecutionPlansListResult);
  expect(() => list({ plans, nextCursor: null })).toThrow();
  expect(list({ plans: plans.slice(0, 25), nextCursor: "next" }).plans).toHaveLength(25);
});
