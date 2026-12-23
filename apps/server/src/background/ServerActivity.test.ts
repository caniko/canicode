import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerActivity from "./ServerActivity.ts";

const durableWorkProbe = Effect.gen(function* () {
  const activity = yield* ServerActivity.make;
  const registered = yield* Deferred.make<Effect.Effect<boolean>>();
  yield* Layer.build(ServerActivity.layerDurableWork).pipe(
    Effect.provideService(ServerActivity.ServerActivity, {
      ...activity,
      register: (probe) => Deferred.succeed(registered, probe).pipe(Effect.asVoid),
    }),
  );
  return yield* Deferred.await(registered);
});

describe("on-demand server shutdown", () => {
  it.effect(
    "waits five minutes after the last socket and does not charge empty polling passes",
    () =>
      Effect.gen(function* () {
        const activity = yield* ServerActivity.make;
        let stops = 0;
        const idle = yield* activity.awaitIdle(() => stops++).pipe(Effect.forkScoped);
        const close = activity.acquire();
        yield* TestClock.adjust("10 minutes");
        expect(stops).toBe(0);
        close();
        yield* TestClock.adjust(299_999);
        expect(stops).toBe(0);
        const pass = activity.acquire(true);
        yield* TestClock.adjust(1);
        expect(stops).toBe(0);
        pass();
        yield* Fiber.join(idle);
        expect(stops).toBe(1);
      }),
  );

  it.effect(
    "invalidates an in-progress idle check even if a job starts and finishes during it",
    () =>
      Effect.gen(function* () {
        const activity = yield* ServerActivity.make;
        const checking = yield* Deferred.make<void>();
        const release = yield* Deferred.make<boolean>();
        yield* activity.register(
          Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const idle = yield* activity.awaitIdle(() => {}).pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 minutes");
        yield* Deferred.await(checking);
        yield* ServerActivity.track(Effect.void).pipe(
          Effect.provideService(ServerActivity.ServerActivity, activity),
        );
        yield* Deferred.succeed(release, false);
        yield* TestClock.adjust(299_999);
        expect(activity.stopping).toBe(false);
        yield* TestClock.adjust(1);
        yield* Fiber.join(idle);
        expect(activity.stopping).toBe(true);
      }),
  );

  it.effect("stays up if an activity probe fails or times out", () =>
    Effect.gen(function* () {
      const activity = yield* ServerActivity.make;
      let stops = 0;
      const idle = yield* activity.awaitIdle(() => stops++).pipe(Effect.forkScoped);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ServerActivity.register(Effect.fail("unavailable"));
          yield* TestClock.adjust("5 minutes");
          expect(stops).toBe(0);
        }),
      ).pipe(Effect.provideService(ServerActivity.ServerActivity, activity));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* activity.register(Effect.never);
          yield* TestClock.adjust("310 seconds");
          expect(stops).toBe(0);
        }),
      );
      yield* TestClock.adjust("5 minutes");
      yield* Fiber.join(idle);
      expect(stops).toBe(1);
    }),
  );

  it.effect("uses indexes for every durable-work check when the server is idle", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const probe = yield* durableWorkProbe;
      let query = "";
      const busy = yield* probe.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          [query] = statement.compile();
          return Effect.succeed(statement);
        }),
      );
      expect(busy).toBe(false);
      const pending = query.match(
        /SELECT 1 FROM orchestration_v2_projection_provider_threads\b[\s\S]*?\bEND\b/,
      )?.[0];
      assert.isDefined(pending);
      for (const select of [pending, query]) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${select}`);
        const details = plan.map((row) => row.detail);
        const accesses = details.filter((detail) => /^(SCAN|SEARCH) (?!CONSTANT ROW)/.test(detail));
        if (select === query) {
          expect(details).toContainEqual(
            expect.stringContaining(
              "orchestration_v2_projection_provider_threads_invalid_json_idx",
            ),
          );
        }
        expect(details).toContainEqual(
          expect.stringContaining("orchestration_v2_projection_provider_threads_pending_tasks_idx"),
        );
        expect(accesses.filter((detail) => !detail.includes(" USING "))).toEqual([]);
      }
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("checks pending background tasks on a WAL reader, not the writer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const database = yield* Layer.build(
        Sqlite.layerFromPath(path.join(directory, "state.sqlite")),
      ).pipe(Effect.provideService(HostProcess.Environment, { T3CODE_SQLITE_READERS: "2" }));
      const sql = Context.get(database, SqlClient.SqlClient);
      const probe = yield* durableWorkProbe.pipe(Effect.provide(database));
      // Only the writer sees this nonempty table shadowing the empty webhook queue.
      yield* sql`CREATE TEMP TABLE scheduled_task_webhook_pending AS SELECT 1`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, provider, status, updated_at, payload_json)
        VALUES ('pt', 'replay', 'idle', '2026-01-01', '{"pendingBackgroundTasks":[{}]}')`;
      expect(yield* probe).toBe(true);
      for (const [payload, busy] of [
        ['{"pendingBackgroundTasks":[]}', false],
        ["", true],
        ["{", true],
        ["{}", false],
      ] as const) {
        yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = ${payload}`;
        expect(yield* probe).toBe(busy);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps undeleted handoffs alive even on archived threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const probe = yield* durableWorkProbe;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, payload_json)
        VALUES ('t', 'p', 'handoff', 'replay', 'full-access', 'default',
                '2026-01-01', '2026-01-01', '2026-01-01', '{"handoff":{"state":"pending"}}')`;
      expect(yield* probe).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = '{"handoff":{"state":"departing"}}'`;
      expect(yield* probe).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{'`;
      expect(yield* probe).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02'`;
      expect(yield* probe).toBe(false);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("retries durable-work index setup after a startup write failure", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA query_only = ON`;
      const probe = yield* durableWorkProbe;
      const ran: string[] = [];
      const capture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            ran.push(statement.compile()[0]);
            return Effect.succeed(statement);
          }),
        );
      expect((yield* Effect.exit(capture(probe)))._tag).toBe("Failure");
      expect(ran).toHaveLength(1);
      expect(ran[0]).toContain("CREATE INDEX");
      yield* sql`PRAGMA query_only = OFF`;
      ran.length = 0;
      expect(yield* capture(probe)).toBe(false);
      expect(ran[0]).toContain("CREATE INDEX");
      expect(ran.at(-1)).toContain("SELECT (");
      ran.length = 0;
      expect(yield* capture(probe)).toBe(false);
      expect(ran).toHaveLength(1);
      expect(ran[0]).toContain("SELECT (");
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect("keeps enabled schedules alive without a client and sleeps after pausing", () =>
    Effect.gen(function* () {
      const activity = yield* ServerActivity.make;
      const sql = yield* SqlClient.SqlClient;
      yield* Layer.build(ServerActivity.layerDurableWork).pipe(
        Effect.provideService(ServerActivity.ServerActivity, activity),
      );
      yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id,
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
        creation_source, created_at, updated_at, last_run_status, run_count)
        VALUES ('nightly', 'nightly', 'run', 1, '{}', 'p', '{}', '{}', 'full-access', 'default',
          'user', 'user', '2026-01-01', '2026-01-01', 'idle', 0)`;
      const idle = yield* activity.awaitIdle(() => {}).pipe(Effect.forkScoped);
      yield* TestClock.adjust("5 minutes");
      expect(activity.stopping).toBe(false);
      yield* sql`UPDATE scheduled_tasks SET enabled = 0`;
      yield* sql`INSERT INTO autopilot_shift VALUES (1, 1, '{"snapshot":{"status":"running"}}')`;
      yield* TestClock.adjust("5 minutes");
      expect(activity.stopping).toBe(false);
      yield* sql`UPDATE autopilot_shift SET payload_json = '{"snapshot":{"status":"finished"}}'`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('r', 't', 1, 'replay', 'waiting', '2026-01-01', '{}')`;
      yield* TestClock.adjust("5 minutes");
      expect(activity.stopping).toBe(false);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      yield* TestClock.adjust("5 minutes");
      yield* Fiber.join(idle);
      expect(activity.stopping).toBe(true);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );
});
