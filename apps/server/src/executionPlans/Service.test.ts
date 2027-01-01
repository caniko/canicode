import { it } from "@effect/vitest";
import {
  EnvironmentId,
  ExecutionPlansCheckResult,
  ExecutionPlansContextResult,
  type ExecutionPlansPrepareInput,
  ModelRoleId,
  Pin,
  Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { generatePlanningPrompt, PLAN_LIMITS } from "@t3tools/shared/executionPlan";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { assert, expect } from "vite-plus/test";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as Plans from "../persistence/ExecutionPlans.ts";
import migrate from "../persistence/Migrations/139_ExecutionPlans.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ExecutionPlanRouting } from "./Routing.ts";
import { ExecutionPlansService, layer } from "./Service.ts";

const database = Plans.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const isContext = Schema.is(ExecutionPlansContextResult);
const isCheck = Schema.is(ExecutionPlansCheckResult);
const projectId = ProjectId.make("project");
const environmentId = EnvironmentId.make("owner");
const instanceId = ProviderInstanceId.make("local");
const now = "2026-01-01T00:00:00.000Z";
const project = Schema.decodeSync(Project)({
  id: projectId,
  title: "Project",
  workspaceRoot: "/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});
const catalog = ["primary", "alternate"].map((model) => ({
  instanceId,
  model,
  optionId: "thinking",
  efforts: ["high", "xhigh"],
  reviewEfforts: ["high"],
  optionDescriptors: [
    {
      type: "select" as const,
      role: "reasoning" as const,
      id: "thinking",
      label: "Thinking",
      options: [
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra high" },
      ],
    },
  ],
}));

function pin(role: string, model = "primary", effort = "high") {
  return { role: ModelRoleId.make(role), pin: Pin.make([instanceId, model, effort]) };
}

const setup = Effect.gen(function* () {
  yield* migrate;
  const repository = yield* Plans.ExecutionPlansRepository;
  const state = {
    active: true,
    model: "primary",
    policySnapshot: "policy-1" as string | null,
    denyReview: false,
    duringCheck: Effect.void as Effect.Effect<void>,
    afterDefaultsRead: Effect.void as Effect.Effect<void>,
  };
  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerEnvironmentIdentity, { getEnvironmentId: Effect.succeed(environmentId) }),
    Layer.mock(ProjectService)({
      getById: (id) =>
        Effect.succeed(state.active && id === projectId ? Option.some(project) : Option.none()),
    }),
    Layer.succeed(ExecutionPlanRouting, {
      getProjectDefault: () => Effect.succeed({ instanceId, model: state.model }),
      buildRoutingContext: (id) =>
        Effect.gen(function* () {
          const { rolesRevision, defaults } = yield* repository.getRoleDefaults(id);
          const projectDefault = { instanceId, model: state.model };
          yield* state.afterDefaultsRead;
          return {
            rolesRevision,
            defaults: [...defaults],
            catalog,
            projectDefault,
            policyRequired: true,
            policySnapshot: state.policySnapshot,
          };
        }),
      checkBindings: (_, bindings) =>
        Effect.gen(function* () {
          yield* state.duringCheck;
          return {
            results: state.denyReview ? [] : [...bindings],
            diagnostics: state.denyReview
              ? [
                  {
                    severity: "error" as const,
                    code: "policy" as const,
                    line: 1,
                    column: 1,
                    field: "reviewModel",
                    message: "Review denied.",
                    fix: "Select another reviewer.",
                  },
                ]
              : [],
            policySnapshot: state.policySnapshot,
          };
        }),
    }),
  );
  const service = yield* ExecutionPlansService.pipe(
    Effect.provide(layer.pipe(Layer.provide(dependencies))),
  );
  const context = yield* service.context({ projectId });
  assert.isTrue(isContext(context));
  const source = generatePlanningPrompt(context.planningPrompt).split("\nExample:\n")[1];
  assert.isDefined(source);
  const preview = yield* service.check({ projectId, source });
  assert.isTrue(isCheck(preview));
  expect(preview.diagnostics).toEqual([]);
  const request: ExecutionPlansPrepareInput = {
    projectId,
    source,
    sourceThreadId: ThreadId.make("origin"),
    requestId: "confirm-1",
    expectedBindings: preview.bindings,
    expectedRolesRevision: preview.rolesRevision,
    expectedPolicySnapshot: preview.policySnapshot,
  };
  return { service, repository, state, request };
});

it.effect("compiles the source on the owner and scopes reads, deletion and tombstones", () =>
  Effect.gen(function* () {
    const { service, request } = yield* setup;
    const input = {
      ...request,
      environmentId: "other",
      expectedBindings: request.expectedBindings.toReversed(),
    };
    const { plan } = yield* service.prepare(input);
    assert.isNotNull(plan);
    expect(plan).toMatchObject({
      source: request.source,
      sourceThreadId: request.sourceThreadId,
      compiled: {
        environmentId,
        projectId,
        rolesRevision: 0,
        policySnapshot: "policy-1",
        waves: [["T0"], ["T1"], ["SI1"], ["FINAL"]],
      },
    });
    expect(
      plan.compiled.threads.map(({ id, run, review }) => ({ threadId: id, run, review })),
    ).toEqual(request.expectedBindings);
    const key = { projectId, planId: plan.planId };
    expect(yield* service.get(key)).toEqual({ plan });
    expect((yield* service.list({ projectId })).plans).toMatchObject([
      { ...key, environmentId, threadCount: 4 },
    ]);
    expect(yield* service.delete(key)).toEqual({ deleted: true });
    expect(yield* service.get(key)).toEqual({ plan: null });
    expect(yield* Effect.flip(service.prepare(input))).toMatchObject({ reason: "deleted" });
  }).pipe(Effect.provide(database)),
);

it.effect("replays a committed request before resolution but not a changed payload", () =>
  Effect.gen(function* () {
    const { service, request, state } = yield* setup;
    const withWarning = { ...request, source: request.source.replace("20000", "21000") };
    const preview = yield* service.check(withWarning);
    expect(preview.diagnostics).toContainEqual(expect.objectContaining({ severity: "warning" }));
    const original = yield* service.prepare(withWarning);
    assert.isNotNull(original.plan);
    state.policySnapshot = "policy-2";
    state.model = "alternate";
    expect(yield* service.prepare(withWarning)).toEqual(original);
    for (const change of [
      { source: `${withWarning.source}\n` },
      { sourceThreadId: ThreadId.make("other") },
      { expectedPolicySnapshot: "policy-2" },
      { expectedRolesRevision: 1 },
      { expectedBindings: [] },
    ]) {
      expect(yield* Effect.flip(service.prepare({ ...withWarning, ...change }))).toMatchObject({
        _tag: "ExecutionPlanConflict",
        reason: "requestHash",
      });
    }
    const sql = yield* SqlClient.SqlClient;
    expect(yield* sql`SELECT request_hash FROM prepared_execution_plans`).toEqual([
      { request_hash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "refuses changed run or review selections, missing bindings, policy and default drift",
  () =>
    Effect.gen(function* () {
      const { service, state, request } = yield* setup;
      for (const side of ["run", "review"] as const) {
        const expectedBindings = request.expectedBindings.map((binding, i) =>
          i
            ? binding
            : {
                ...binding,
                [side]: {
                  ...binding[side],
                  selection: {
                    ...binding[side].selection,
                    options: [{ id: "thinking", value: "low" }],
                  },
                },
              },
        );
        expect(yield* Effect.flip(service.prepare({ ...request, expectedBindings }))).toMatchObject(
          {
            _tag: "ExecutionPlanStaleResolutionError",
            reason: "bindings",
          },
        );
      }
      expect(
        yield* Effect.flip(service.prepare({ ...request, expectedBindings: [] })),
      ).toMatchObject({ reason: "bindings" });
      state.model = "alternate";
      expect(yield* Effect.flip(service.prepare(request))).toMatchObject({ reason: "bindings" });
      state.model = "primary";
      state.denyReview = true;
      expect(yield* Effect.flip(service.prepare(request))).toMatchObject({ reason: "bindings" });
      state.denyReview = false;
      state.duringCheck = Effect.sync(() => {
        state.model = "alternate";
      });
      expect(yield* Effect.flip(service.prepare(request))).toMatchObject({ reason: "bindings" });
      state.model = "primary";
      state.duringCheck = Effect.sync(() => {
        state.policySnapshot = "policy-2";
      });
      expect(yield* Effect.flip(service.prepare(request))).toMatchObject({
        reason: "policySnapshot",
        detail: JSON.stringify({ rolesRevision: 0, policySnapshot: "policy-2" }),
      });
      expect(yield* Effect.flip(service.prepare(request))).toMatchObject({
        reason: "policySnapshot",
      });
      expect((yield* service.list({ projectId })).plans).toEqual([]);
    }).pipe(Effect.provide(database)),
);

it.effect("returns policy diagnostics and no bindings when preflight fails during check", () =>
  Effect.gen(function* () {
    const { service, state, request } = yield* setup;
    state.duringCheck = Effect.sync(() => {
      state.denyReview = true;
      state.policySnapshot = null;
    });
    const preview = yield* service.check(request);
    expect(preview.bindings).toEqual([]);
    expect(preview.policySnapshot).toBeNull();
    expect(preview.diagnostics).toMatchObject([{ code: "policy", message: "Review denied." }]);
    assert.isTrue(isCheck(preview));
  }).pipe(Effect.provide(database)),
);

it.effect("discards bindings approved against a different policy than the catalog", () =>
  Effect.gen(function* () {
    const { service, state, request } = yield* setup;
    state.duringCheck = Effect.sync(() => {
      state.policySnapshot = "policy-2";
    });
    const preview = yield* service.check(request);
    expect(preview.bindings).toEqual([]);
    expect(preview.diagnostics).toMatchObject([{ severity: "error", code: "policy" }]);
    state.policySnapshot = "policy-1";
    const changed = { ...request, expectedPolicySnapshot: "policy-2" };
    expect(yield* Effect.flip(service.prepare(changed))).toMatchObject({
      reason: "policySnapshot",
    });
    expect((yield* service.list({ projectId })).plans).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect("rejects workspace drift after the final routing snapshot was read", () =>
  Effect.gen(function* () {
    const { service, state, request } = yield* setup;
    state.duringCheck = Effect.sync(() => {
      state.afterDefaultsRead = Effect.sync(() => {
        state.model = "alternate";
      });
    });
    expect(yield* Effect.flip(service.prepare(request))).toMatchObject({
      _tag: "ExecutionPlanStaleResolutionError",
      reason: "bindings",
    });
    expect((yield* service.list({ projectId })).plans).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect("rechecks the defaults revision in the insert transaction", () =>
  Effect.gen(function* () {
    const { service, request, state, repository } = yield* setup;
    state.duringCheck = Effect.sync(() => {
      state.afterDefaultsRead = repository
        .setRoleDefaultsCas({
          projectId,
          expectedRevision: 0,
          defaults: [pin("worker_standard")],
          updatedAt: now,
        })
        .pipe(
          Effect.orDie,
          Effect.map(() => {
            state.afterDefaultsRead = Effect.void;
          }),
        );
    });
    expect(yield* Effect.flip(service.prepare(request))).toMatchObject({
      _tag: "ExecutionPlanStaleResolutionError",
      reason: "rolesRevision",
      detail: JSON.stringify({ rolesRevision: 1, policySnapshot: "policy-1" }),
    });
    state.duringCheck = Effect.void;
    expect(yield* Effect.flip(service.prepare(request))).toMatchObject({ reason: "rolesRevision" });
    expect((yield* service.list({ projectId })).plans).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect("rejects deleted projects even on retry and when deletion races validation", () =>
  Effect.gen(function* () {
    const { service, request, state, repository } = yield* setup;
    const { plan } = yield* service.prepare(request);
    assert.isNotNull(plan);
    const key = { projectId, planId: plan.planId };
    state.duringCheck = Effect.sync(() => {
      state.active = false;
    });
    expect(yield* Effect.flip(service.prepare({ ...request, requestId: "new" }))).toMatchObject({
      _tag: "ProjectNotFoundError",
    });
    const outcomes = yield* Effect.all(
      [
        service.context({ projectId }),
        service.list({ projectId }),
        service.get(key),
        service.check(request),
        service.prepare(request),
        service.delete(key),
        service.setDefaults({ projectId, defaults: [], expectedRevision: 0 }),
      ],
      { mode: "result" },
    );
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ failure: { _tag: "ProjectNotFoundError" } });
    }
    expect((yield* repository.listPrepared({ projectId })).plans).toMatchObject([key]);
  }).pipe(Effect.provide(database)),
);

it.effect("checks every pin and enforces compare-and-swap, including clearing defaults", () =>
  Effect.gen(function* () {
    const { service, state } = yield* setup;
    const worker = pin("worker_standard", "alternate");
    for (const invalid of [
      pin("integrator", "unknown"),
      pin("worker_complex", "primary", "invalid"),
      pin("reviewer_standard", "primary", "xhigh"),
    ]) {
      expect(
        yield* Effect.flip(
          service.setDefaults({ projectId, expectedRevision: 0, defaults: [worker, invalid] }),
        ),
      ).toMatchObject({ _tag: "ProjectInvalidError" });
    }
    state.denyReview = true;
    expect(
      yield* Effect.flip(
        service.setDefaults({
          projectId,
          expectedRevision: 0,
          defaults: [worker, pin("reviewer_standard")],
        }),
      ),
    ).toMatchObject({ _tag: "ProjectInvalidError" });
    const input = { projectId, expectedRevision: 0, defaults: [worker] };
    expect(yield* service.setDefaults(input)).toEqual({ rolesRevision: 1, defaults: [worker] });
    expect(yield* Effect.flip(service.setDefaults(input))).toMatchObject({
      _tag: "ExecutionPlanConflict",
      reason: "rolesRevision",
    });
    expect((yield* service.context({ projectId })).routing.defaults).toEqual([worker]);
    expect(yield* service.setDefaults({ projectId, expectedRevision: 1, defaults: [] })).toEqual({
      rolesRevision: 2,
      defaults: [],
    });
  }).pipe(Effect.provide(database)),
);

it.effect(
  "limits UTF-8 bytes before hashing, accepts exactly 512 KiB, and never saves parse errors",
  () =>
    Effect.gen(function* () {
      const { service, request } = yield* setup;
      const bad = yield* service.prepare({
        ...request,
        source: "not a plan",
        expectedBindings: [],
      });
      expect(bad.plan).toBeNull();
      expect(bad.diagnostics.some((issue) => issue.severity === "error")).toBe(true);
      const remaining = PLAN_LIMITS.maxBytes - Buffer.byteLength(request.source) - 1;
      const source = `${request.source}\n${"é".repeat(Math.floor(remaining / 2))}${" ".repeat(remaining % 2)}`;
      expect(yield* service.prepare({ ...request, source: `${source}x` })).toMatchObject({
        plan: null,
        diagnostics: [{ severity: "error", code: "limit" }],
      });
      expect((yield* service.prepare({ ...request, source })).plan?.source).toBe(source);
    }).pipe(Effect.provide(database)),
);
