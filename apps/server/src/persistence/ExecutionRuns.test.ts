import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ExecutionRunId,
  type ExecutionRunNodeState,
  GitRefName,
  PlanId,
  PlanThreadId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { runOrderedV2StartupPhases } from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ExecutionPlans from "./ExecutionPlans.ts";
import { ExecutionRunsRepository, layer } from "./ExecutionRuns.ts";
import { runMigrations } from "./Migrations.ts";
import { hasProtectedProjectP5Rows, hasProtectedThreadP5Rows } from "./Services/DeleteGuards.ts";
import * as Sqlite from "./Sqlite.ts";

const createdAt = "2026-01-01T00:00:00.000Z";
const updatedAt = "2026-01-01T00:01:00.000Z";
const first = PlanThreadId.make("T1");
const second = PlanThreadId.make("T2");
const key = { projectId: ProjectId.make("project-a"), runId: ExecutionRunId.make("run-a") };
const input = {
  ...key,
  requestId: "request-a",
  requestHash: "hash-a",
  environmentId: EnvironmentId.make("env-a"),
  preparedPlanId: "plan-a",
  baseBranchRef: GitRefName.make("main"),
  maxConcurrency: 2,
  createdAt,
  planThreadIds: [first, second],
};
const database = layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

describe("ExecutionRunsRepository", () => {
  it.effect("replays the current run by request, rejects hash changes and stale revisions", () =>
    Effect.gen(function* () {
      const repo = yield* ExecutionRunsRepository;
      const run = yield* repo.createRunIdempotent(input);
      expect(run.nodes).toMatchObject({
        [first]: { planThreadId: first, status: "pending", attempt: 0 },
        [second]: { planThreadId: second, status: "pending", handoffs: [] },
      });
      expect(yield* repo.getRun(key)).toEqual(run);
      const change = { ...key, expectedRevision: run.revision, updatedAt, completedAt: null };
      const { revision } = yield* repo.updateRunStatusCas({ ...change, status: "paused" });
      expect(revision).toBe(run.revision + 1);
      expect(
        yield* Effect.flip(repo.updateRunStatusCas({ ...change, status: "running" })),
      ).toMatchObject({
        _tag: "ExecutionRunConflict",
        reason: "revision",
      });
      const retry = { ...input, runId: ExecutionRunId.make("retry") };
      expect(yield* repo.createRunIdempotent(retry)).toEqual({
        ...run,
        status: "paused",
        updatedAt,
        revision,
      });
      expect(
        yield* Effect.flip(repo.createRunIdempotent({ ...retry, requestHash: "changed" })),
      ).toMatchObject({
        _tag: "ExecutionRunConflict",
        reason: "requestHash",
      });
      expect(yield* repo.getRun(retry)).toBeNull();
    }).pipe(Effect.provide(database)),
  );

  it.effect("rolls back creation on node failure and node changes on event failure", () =>
    Effect.gen(function* () {
      const repo = yield* ExecutionRunsRepository;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TRIGGER reject_node BEFORE INSERT ON execution_run_nodes
        WHEN NEW.plan_thread_id = 'T2' BEGIN SELECT RAISE(ABORT, 'node failure'); END
      `;
      yield* Effect.flip(repo.createRunIdempotent(input));
      expect(yield* repo.getRun(key)).toBeNull();
      expect(yield* sql`SELECT * FROM execution_run_nodes`).toEqual([]);
      yield* sql`DROP TRIGGER reject_node`;
      const run = yield* repo.createRunIdempotent(input);
      yield* sql`
        CREATE TRIGGER reject_event BEFORE INSERT ON execution_run_events
        BEGIN SELECT RAISE(ABORT, 'event failure'); END
      `;
      const pending = run.nodes[first];
      assert.isDefined(pending);
      const node = { ...pending, status: "running" } as const;
      yield* Effect.flip(repo.updateNodeState({ ...key, node, updatedAt }));
      expect(yield* repo.getRun(key)).toEqual(run);
      expect(yield* repo.listEventsSince(key)).toEqual([]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("persists complete node transitions and replays events strictly after the cursor", () =>
    Effect.gen(function* () {
      const repo = yield* ExecutionRunsRepository;
      const run = yield* repo.createRunIdempotent(input);
      const node: ExecutionRunNodeState = {
        planThreadId: first,
        status: "handoff",
        attempt: 1,
        fixCyclesUsed: 1,
        runtimeThreadId: ThreadId.make("runtime"),
        reviewerThreadId: ThreadId.make("reviewer"),
        worktreePath: "/work/build",
        baseRefSha: "a".repeat(40),
        headCommitSha: "b".repeat(40),
        peakTokensObserved: 12000,
        handoffs: [
          {
            threadId: first,
            continuationIndex: 1,
            wordCount: 3,
            summary: "Compiled",
            changedFiles: ["main.ts"],
            verificationResults: "Passed",
            remainingWork: "Review",
            createdAt: updatedAt,
          },
        ],
        diffViolations: ["extra.ts"],
        blockingReason: null,
        startedAt: createdAt,
        completedAt: null,
      };
      const transition = yield* repo.updateNodeState({ ...key, node, updatedAt });
      expect(yield* repo.getRun(key)).toEqual({
        ...run,
        nodes: { ...run.nodes, [first]: node },
        updatedAt,
        revision: run.revision + 1,
      });
      const event = { type: "review", payload: { files: ["main.ts"] }, createdAt: updatedAt };
      const { seq } = yield* repo.appendEvent({ ...key, ...event });
      expect(seq).toBeGreaterThan(transition.seq);
      const tail = { ...event, seq, runId: key.runId };
      expect(yield* repo.listEventsSince(key)).toEqual([
        {
          seq: transition.seq,
          runId: key.runId,
          type: "node.updated",
          payload: { planThreadId: first, status: "handoff", attempt: 1 },
          createdAt: updatedAt,
        },
        tail,
      ]);
      expect(yield* repo.listEventsSince({ ...key, since: transition.seq })).toEqual([tail]);
      expect(yield* repo.listEventsSince({ ...key, since: seq })).toEqual([]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("caps pages at 25 and breaks timestamp ties across the cursor", () =>
    Effect.gen(function* () {
      const repo = yield* ExecutionRunsRepository;
      const ids = Array.from({ length: 26 }, (_, i) => ExecutionRunId.make(`run-${i + 10}`));
      for (const runId of ids) {
        yield* repo.createRunIdempotent({
          ...input,
          runId,
          requestId: runId,
          createdAt: runId === ids[0] ? updatedAt : createdAt,
        });
      }
      const page = yield* repo.listRuns({ projectId: key.projectId, limit: 100 });
      expect(page.runs.map((run) => run.id)).toEqual([ids[0], ...ids.slice(2).reverse()]);
      expect(page.runs[0]).toMatchObject({ nodeCount: 2, status: "running" });
      expect(page.runs[0]).not.toHaveProperty("nodes");
      assert.isNotNull(page.nextCursor);
      const next = yield* repo.listRuns({ projectId: key.projectId, cursor: page.nextCursor });
      expect(next.runs.map((run) => run.id)).toEqual([ids[1]]);
      expect(next.nextCursor).toBeNull();
    }).pipe(Effect.provide(database)),
  );

  it.effect("isolates projects and purges all child rows on repeated deletion", () =>
    Effect.gen(function* () {
      const repo = yield* ExecutionRunsRepository;
      const sql = yield* SqlClient.SqlClient;
      const other = { projectId: ProjectId.make("project-b"), runId: ExecutionRunId.make("run-b") };
      yield* repo.createRunIdempotent(input);
      const wrongProject = { ...key, projectId: other.projectId };
      expect(
        yield* Effect.flip(repo.createRunIdempotent({ ...input, ...wrongProject })),
      ).toMatchObject({
        _tag: "ExecutionRunConflict",
        reason: "runId",
      });
      const retained = yield* repo.createRunIdempotent({ ...input, ...other });
      const event = { type: "started", payload: null, createdAt };
      yield* repo.appendEvent({ ...key, ...event });
      const { seq } = yield* repo.appendEvent({ ...other, ...event });
      expect(yield* repo.listEventsSince(wrongProject)).toEqual([]);
      yield* Effect.flip(repo.appendEvent({ ...wrongProject, ...event }));
      yield* repo.purgeForDeletedProject(key.projectId);
      yield* repo.purgeForDeletedProject(key.projectId);
      expect(yield* repo.getRun(key)).toBeNull();
      expect(
        yield* sql`SELECT run_id FROM execution_run_nodes WHERE run_id = ${key.runId}`,
      ).toEqual([]);
      expect(
        yield* sql`SELECT run_id FROM execution_run_events WHERE run_id = ${key.runId}`,
      ).toEqual([]);
      expect(yield* repo.getRun(other)).toEqual(retained);
      expect(yield* repo.listEventsSince(other)).toEqual([{ ...event, runId: other.runId, seq }]);
    }).pipe(Effect.provide(database)),
  );
});

const tables = [
  "execution_runs",
  "execution_run_nodes",
  "execution_run_events",
  "execution_run_inputs",
  "execution_run_revisions",
  "canicode_invocations",
  "canicode_execution_evidence",
];
const snapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(tables, (table) => sql`SELECT * FROM ${sql(table)} ORDER BY rowid`);
});

const seedRun = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO execution_runs (
      project_id, run_id, request_id, request_hash, environment_id, prepared_plan_id,
      base_branch_ref, max_concurrency, status, revision, created_at, updated_at
    ) VALUES (
      ${key.projectId}, ${key.runId}, 'request', 'hash', 'env', ${input.preparedPlanId},
      'main', 1, 'running', 1, ${createdAt}, ${updatedAt}
    )
  `;
  yield* sql`INSERT INTO execution_run_nodes (run_id, plan_thread_id, state_json)
    VALUES (${key.runId}, ${first}, '{"version":99,"status":"future"}')`;
  yield* sql`INSERT INTO execution_run_events (run_id, type, payload_json, created_at)
    VALUES (${key.runId}, 'future', '{"version":99}', ${createdAt})`;
  yield* sql`INSERT INTO execution_run_inputs (run_id, compiled_json, root_sha, workspace_root)
    VALUES (${key.runId}, '{"version":99}', 'root', '/project')`;
  yield* sql`INSERT INTO execution_run_revisions (run_id, revision, delta_json)
    VALUES (${key.runId}, 1, '{"version":99,"delta":"future"}')`;
});

const seedAttempts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO canicode_invocations (
      invocation_id, version, environment_id, project_id, scope_kind, scope_id,
      request_id, request_hash, requested_target_json, created_at
    ) VALUES
      ('chat', 99, 'env', 'chat-project', 'thread', 'parent', 'request', 'hash', 'opaque', ${createdAt}),
      ('node', 99, 'env', ${key.projectId}, 'run_node', 'not-a-thread', 'request', 'hash', 'opaque', ${createdAt})
  `;
  yield* sql`
    INSERT INTO canicode_execution_evidence (
      invocation_id, attempt, version, run_id, plan_thread_id, child_thread_id,
      binding_json, state, created_at, updated_at
    ) VALUES
      ('chat', 1, 99, NULL, NULL, NULL, 'opaque', 'future', ${createdAt}, ${updatedAt}),
      ('node', 1, 99, ${key.runId}, ${first}, 'child', 'opaque', 'running', ${createdAt}, ${updatedAt})
  `;
});

// Reproduce both deployed 141 tails, leaving the ledger gaps for the bridge to converge.
const gappedDatabase = (gap: 139 | 140) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* runMigrations({ toMigrationInclusive: 141 });
      yield* sql`DROP TABLE execution_run_events`;
      yield* sql`DROP TABLE execution_run_nodes`;
      yield* sql`DROP TABLE execution_runs`;
      if (gap === 139) {
        yield* sql`DROP TABLE prepared_execution_plans`;
        yield* sql`DROP TABLE execution_plan_role_defaults`;
      }
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN ${gap} AND 140`;
      yield* runMigrations();
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("P5 delete guards", () => {
  it.effect.each([
    { history: "fresh", db: Sqlite.layerMemory },
    { history: "141 without 140", db: gappedDatabase(140) },
    { history: "141 without 139 and 140", db: gappedDatabase(139) },
  ])("uses indexed owner lookups and retains referenced plans: $history", ({ db }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plans = yield* ExecutionPlans.ExecutionPlansRepository;
      const plan = {
        projectId: key.projectId,
        planId: PlanId.make(input.preparedPlanId),
        deletedAt: updatedAt,
      };
      const other = { ...plan, projectId: ProjectId.make("unrelated") };
      const unused = { ...plan, planId: PlanId.make("unused") };
      for (const { projectId, planId } of [plan, other, unused]) {
        yield* sql`
            INSERT INTO prepared_execution_plans (
              project_id, plan_id, request_id, request_hash, format_version, title, source,
              compiled_json, prepared_at
            ) VALUES (${projectId}, ${planId}, ${planId}, 'hash', 1, 'title', 'source', '{"compiled":{}}', ${createdAt})
          `;
      }
      yield* seedRun;
      expect(yield* hasProtectedProjectP5Rows(sql, key.projectId)).toBe(true);
      yield* sql`UPDATE execution_runs SET status = 'completed', completed_at = ${updatedAt}`;
      expect(yield* hasProtectedProjectP5Rows(sql, key.projectId)).toBe(true);
      expect(yield* plans.deletePrepared(plan)).toBe(false);
      yield* sql`UPDATE execution_runs SET status = 'running', completed_at = NULL`;
      yield* seedAttempts;
      const before = yield* snapshot;
      expect(yield* hasProtectedProjectP5Rows(sql, "chat-project")).toBe(true);
      expect(yield* hasProtectedThreadP5Rows(sql, [])).toBe(false);
      expect(yield* hasProtectedThreadP5Rows(sql, ["other", "parent"])).toBe(true);
      expect(yield* hasProtectedThreadP5Rows(sql, ["other", "child"])).toBe(true);

      const statements: Statement.Statement<unknown>[] = [];
      const observe: Statement.Transformer = (statement) => {
        statements.push(statement);
        return Effect.succeed(statement);
      };
      yield* Effect.gen(function* () {
        expect(yield* hasProtectedProjectP5Rows(sql, other.projectId)).toBe(false);
        expect(yield* hasProtectedThreadP5Rows(sql, ["other", "not-a-thread"])).toBe(false);
        expect(yield* plans.deletePrepared(plan)).toBe(false);
      }).pipe(Effect.provideService(Statement.CurrentTransformer, observe));
      const searches: string[] = [];
      for (const statement of statements) {
        const rows = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${statement}`;
        for (const { detail } of rows) {
          expect(detail).not.toMatch(/^SCAN (execution_|canicode_|prepared_execution_plans)/);
          if (detail.startsWith("SEARCH ")) searches.push(detail);
        }
      }
      expect(searches).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^SEARCH canicode_invocations .*\(project_id=\?\)/),
          expect.stringMatching(/^SEARCH execution_runs .*\(project_id=\?\)/),
          expect.stringMatching(/^SEARCH canicode_invocations .*\(scope_id=\?\)/),
          expect.stringMatching(/^SEARCH canicode_execution_evidence .*\(child_thread_id=\?\)/),
          expect.stringMatching(
            /^SEARCH execution_runs .*\(project_id=\? AND prepared_plan_id=\?\)/,
          ),
        ]),
      );
      expect(yield* plans.deletePrepared(other)).toBe(true);
      expect(yield* plans.deletePrepared(unused)).toBe(true);
      expect(yield* snapshot).toEqual(before);
      for (const status of ["paused", "failed", "cancelled", "future"]) {
        yield* sql`UPDATE execution_runs SET status = ${status}`;
        expect(yield* plans.deletePrepared(plan)).toBe(false);
      }
      expect(
        yield* sql`SELECT title, source, compiled_json, deleted_at FROM prepared_execution_plans
            WHERE project_id = ${plan.projectId} AND plan_id = ${plan.planId}`,
      ).toEqual([
        { title: "title", source: "source", compiled_json: '{"compiled":{}}', deleted_at: null },
      ]);
    }).pipe(Effect.provide(ExecutionPlans.layer.pipe(Layer.provideMerge(db)))),
  );
});

const recoveryLayer = Layer.merge(ProviderRuntimeRecovery.layer, LegacyV1ThreadImporter.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderReplayHarness.layerWithRegistry(
        { name: "bridge-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
      ),
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ProjectionMaintenance.layer,
      IdAllocator.layer,
      ServerSettings.layerTest(),
    ).pipe(Layer.provideMerge(Sqlite.layerMemory)),
  ),
);

it.effect.each(["valid", "malformed"] as const)(
  "isolates opaque P5 rows during ordered startup with a %s legacy projection",
  (legacy) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* seedRun;
      yield* seedAttempts;
      const before = yield* snapshot;
      const threadId = ThreadId.make("parent");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = yield* DateTime.now;
      const commandId = CommandId.make("ordinary");
      const thread = {
        id: threadId,
        projectId: ProjectId.make("chat-project"),
        title: "Ordinary chat",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      } as const;
      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make("created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
        effects: [
          {
            id: "start",
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: RunId.make(key.runId) },
          },
          { id: "replay", commandId, threadId, request: { type: "thread-content.purge" } },
        ],
      });
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', lease_owner = 'lost'`;
      if (legacy === "malformed") {
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
      }

      const workerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
      const startup = runOrderedV2StartupPhases({ startRelay: Effect.void, workerFiberRef });
      const touched: string[] = [];
      const observe: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        const normalized = query.toLowerCase();
        if (
          tables.some((table) => normalized.includes(table)) &&
          !/^\s*select 1 where exists\s*\(/.test(normalized)
        ) {
          touched.push(query);
        }
        return Effect.succeed(statement);
      };
      yield* Effect.gen(function* () {
        if (legacy === "malformed") {
          expect(yield* Effect.flip(startup)).toMatchObject({
            _tag: "ProviderRuntimeRecoveryError",
            operation: "read-projections",
            threadId,
          });
          expect(yield* Ref.get(workerFiberRef)).toBeNull();
          return;
        }
        expect(yield* startup).toMatchObject({ retiredEffects: 1, requeuedEffects: 1 });
        yield* outbox.awaitSettled("replay");
        expect(
          yield* sql`SELECT effect_id, status, lease_owner FROM orchestration_v2_effect_outbox ORDER BY effect_id`,
        ).toEqual([
          { effect_id: "replay", status: "succeeded", lease_owner: null },
          { effect_id: "start", status: "cancelled", lease_owner: null },
        ]);
        const expiredId = ThreadId.make("expired");
        const expired = {
          ...thread,
          id: expiredId,
          lineage: { ...thread.lineage, rootThreadId: expiredId },
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make("expired-created"),
              type: "thread.created",
              threadId: expiredId,
              occurredAt: now,
              payload: expired,
            },
            {
              id: EventId.make("expired-deleted"),
              type: "thread.deleted",
              threadId: expiredId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...expired, deletedAt: now },
            },
          ],
        });
        expect((yield* maintenance.pruneEventStore()).purgedRowCount).toBeGreaterThan(0);
        expect(
          yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`,
        ).toEqual([{ thread_id: threadId }]);
      }).pipe(Effect.provideService(Statement.CurrentTransformer, observe), Effect.scoped);
      expect(touched).toEqual([]);
      expect(yield* snapshot).toEqual(before);
    }).pipe(Effect.provide(recoveryLayer)),
);
