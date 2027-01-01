import { it } from "@effect/vitest";
import {
  DEFAULT_BUDGET,
  EnvironmentId,
  ModelRoleId,
  type ModelRolePins,
  PlanId,
  type PreparedPlan,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { assert, expect } from "vite-plus/test";

import { ExecutionPlansRepository, layer } from "./ExecutionPlans.ts";
import migrate from "./Migrations/139_ExecutionPlans.ts";
import * as Sqlite from "./Sqlite.ts";

const database = layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const setup = Effect.gen(function* () {
  yield* migrate;
  return yield* ExecutionPlansRepository;
});
const projectId = ProjectId.make("project");
const other = ProjectId.make("other");
const environmentId = EnvironmentId.make("local");
const now = "2026-01-02T00:00:00.000Z";
const later = "2026-01-03T00:00:00.000Z";
const defaults: ModelRolePins = [
  {
    role: ModelRoleId.make("worker"),
    pin: [ProviderInstanceId.make("local"), "worker-v1", "high"],
  },
];
const update = { projectId, defaults, updatedAt: now, expectedRevision: 0 };

function prepare(id: string, project = projectId, rolesRevision = 0, createdAt = now) {
  const plan: PreparedPlan = {
    planId: PlanId.make(id),
    createdAt,
    source: `source for ${id}`,
    compiled: {
      version: 1,
      projectId: project,
      environmentId,
      title: `Plan ${id}`,
      budget: DEFAULT_BUDGET,
      reviewPolicy: {
        freshContext: true,
        inputs: ["acceptance", "ownedDiff", "testOutput"],
        maxPasses: 1,
        maxFixCycles: 2,
      },
      handoffMaxWords: 250,
      threads: [],
      edges: [],
      waves: [],
      criticalPath: [],
      maxParallelism: 0,
      initialFrontier: [],
      rolesRevision,
      policySnapshot: null,
    },
  };
  return {
    projectId: project,
    requestId: `request-${id}`,
    requestHash: `hash-${id}`,
    expectedRolesRevision: rolesRevision,
    plan,
  };
}

it.effect("only creates defaults at revision zero and rejects stale writers", () =>
  Effect.gen(function* () {
    const repo = yield* setup;
    const stale = { ...update, expectedRevision: 1, defaults: [] };
    const conflict = { _tag: "ExecutionPlanConflict", reason: "rolesRevision" };
    expect(yield* Effect.flip(repo.setRoleDefaultsCas(stale))).toMatchObject(conflict);
    expect(yield* repo.setRoleDefaultsCas(update)).toEqual({ rolesRevision: 1, defaults });
    expect(yield* Effect.flip(repo.setRoleDefaultsCas(update))).toMatchObject(conflict);
    expect(yield* repo.getRoleDefaults(projectId)).toEqual({ rolesRevision: 1, defaults });
    yield* repo.setRoleDefaultsCas(stale);
    expect(yield* Effect.flip(repo.setRoleDefaultsCas({ ...stale, defaults }))).toMatchObject(
      conflict,
    );
    expect(yield* repo.getRoleDefaults(projectId)).toEqual({ rolesRevision: 2, defaults: [] });
    expect(yield* repo.getRoleDefaults(other)).toEqual({ rolesRevision: 0, defaults: [] });
  }).pipe(Effect.provide(database)),
);

it.effect(
  "replays the original snapshot across revisions but rejects changed hashes and stale inserts",
  () =>
    Effect.gen(function* () {
      const repo = yield* setup;
      const request = prepare("first");
      const plan = { ...request.plan, sourceThreadId: ThreadId.make("origin") };
      yield* repo.insertPreparedIdempotent({ ...request, plan });
      expect(yield* repo.insertPreparedIdempotent(request)).toEqual(plan);
      expect(
        yield* Effect.flip(repo.insertPreparedIdempotent({ ...request, requestId: "different" })),
      ).toMatchObject({ _tag: "ExecutionPlanConflict", reason: "planId" });
      yield* repo.setRoleDefaultsCas(update);
      const retry = { ...request, plan: prepare("replacement", projectId, 1, later).plan };
      expect(yield* repo.insertPreparedIdempotent(retry)).toEqual(plan);
      expect(
        yield* Effect.flip(repo.insertPreparedIdempotent({ ...retry, requestHash: "changed" })),
      ).toMatchObject({ _tag: "ExecutionPlanConflict", reason: "requestHash" });
      const second = prepare("second");
      for (const expectedRolesRevision of [0, 1]) {
        expect(
          yield* Effect.flip(repo.insertPreparedIdempotent({ ...second, expectedRolesRevision })),
        ).toMatchObject({ _tag: "ExecutionPlanConflict", reason: "rolesRevision" });
      }
      expect(yield* repo.getPrepared({ projectId, planId: second.plan.planId })).toBeNull();
      yield* repo.insertPreparedIdempotent(prepare("second", projectId, 1));
      expect(yield* repo.getPrepared({ projectId, planId: plan.planId })).toEqual(plan);
      expect(yield* repo.getPrepared({ projectId: other, planId: plan.planId })).toBeNull();
      expect(
        yield* Effect.flip(repo.insertPreparedIdempotent({ ...request, projectId: other })),
      ).toMatchObject({ reason: "projectId" });
      const otherRequest = prepare("first", other);
      yield* repo.insertPreparedIdempotent(otherRequest);
      expect(yield* repo.insertPreparedIdempotent({ ...request, projectId: other })).toEqual(
        otherRequest.plan,
      );
    }).pipe(Effect.provide(database)),
);

it.effect("pages summaries by descending time and id, even after deleting the cursor", () =>
  Effect.gen(function* () {
    const repo = yield* setup;
    for (let i = 10; i <= 35; i++) {
      yield* repo.insertPreparedIdempotent(prepare(String(i)));
    }
    const latest = prepare("01", projectId, 0, later);
    const sourceThreadId = ThreadId.make("origin");
    yield* repo.insertPreparedIdempotent({ ...latest, plan: { ...latest.plan, sourceThreadId } });
    yield* repo.insertPreparedIdempotent(prepare("99", other, 0, later));
    const page = yield* repo.listPrepared({ projectId, limit: 50 });
    expect(page.plans.map((p) => p.planId)).toEqual([
      "01",
      ...Array.from({ length: 24 }, (_, i) => String(35 - i)),
    ]);
    expect(page.plans[0]).toStrictEqual({
      projectId,
      environmentId,
      planId: "01",
      createdAt: later,
      title: "Plan 01",
      threadCount: 0,
      sourceThreadId,
    });
    const cursor = page.nextCursor;
    assert.isNotNull(cursor);
    yield* repo.deletePrepared({ projectId, planId: PlanId.make("12"), deletedAt: later });
    const next = yield* repo.listPrepared({ projectId, cursor, limit: 1 });
    expect(next.plans).toStrictEqual([
      { projectId, environmentId, planId: "11", createdAt: now, title: "Plan 11", threadCount: 0 },
    ]);
    assert.isNotNull(next.nextCursor);
    const last = yield* repo.listPrepared({ projectId, cursor: next.nextCursor });
    expect(last.plans.map((p) => p.planId)).toEqual(["10"]);
    expect(last.nextCursor).toBeNull();
  }).pipe(Effect.provide(database)),
);

it.effect("wipes a plan once, hides it and keeps its request reserved", () =>
  Effect.gen(function* () {
    const repo = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const request = prepare("one");
    const key = { projectId, planId: request.plan.planId };
    yield* repo.insertPreparedIdempotent(request);
    expect(yield* repo.deletePrepared({ ...key, projectId: other, deletedAt: now })).toBe(false);
    expect(yield* repo.deletePrepared({ ...key, deletedAt: now })).toBe(true);
    expect(yield* repo.deletePrepared({ ...key, deletedAt: later })).toBe(false);
    expect(yield* repo.getPrepared(key)).toBeNull();
    expect(yield* repo.listPrepared({ projectId })).toEqual({ plans: [], nextCursor: null });
    expect(
      yield* sql`SELECT title, source, compiled_json, deleted_at FROM prepared_execution_plans`,
    ).toEqual([{ title: "", source: "", compiled_json: "", deleted_at: now }]);
    expect(yield* Effect.flip(repo.insertPreparedIdempotent(request))).toMatchObject({
      _tag: "ExecutionPlanConflict",
      reason: "deleted",
    });
  }).pipe(Effect.provide(database)),
);

it.effect("purges both tables on deletion and sweeps deleted and missing projects repeatedly", () =>
  Effect.gen(function* () {
    const repo = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const missing = ProjectId.make("missing");
    const deleted = ProjectId.make("deleted");
    for (const id of [projectId, other, missing, deleted]) {
      yield* repo.setRoleDefaultsCas({ ...update, projectId: id });
      yield* repo.insertPreparedIdempotent(prepare("shared", id, 1));
    }
    yield* repo.deletePrepared({ projectId, planId: PlanId.make("shared"), deletedAt: now });
    for (let i = 0; i < 2; i++) yield* repo.purgeForDeletedProject(projectId);
    expect(yield* repo.getRoleDefaults(projectId)).toEqual({ rolesRevision: 0, defaults: [] });
    yield* repo.insertPreparedIdempotent(prepare("shared"));
    const projects = [
      { projectId: other, deletedAt: null },
      { projectId: deleted, deletedAt: now },
    ];
    for (let i = 0; i < 2; i++) yield* repo.sweepOrphanedProjects(projects);
    expect(yield* sql`SELECT project_id FROM execution_plan_role_defaults`).toEqual([
      { project_id: other },
    ]);
    expect(yield* sql`SELECT project_id FROM prepared_execution_plans`).toEqual([
      { project_id: other },
    ]);
    yield* repo.sweepOrphanedProjects([]);
    expect(yield* repo.getRoleDefaults(other)).toEqual({ rolesRevision: 0, defaults: [] });
    expect(yield* repo.listPrepared({ projectId: other })).toEqual({ plans: [], nextCursor: null });
  }).pipe(Effect.provide(database)),
);
