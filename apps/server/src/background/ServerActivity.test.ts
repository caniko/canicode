import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerActivity from "./ServerActivity.ts";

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
