import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

const idleNanos = 300_000_000_000n;

export const make = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const probes = new Set<Effect.Effect<boolean>>();
  let generation = 0;
  let active = 0;
  let passes = 0;
  let stopping = false;
  let deadline = 0n;
  let drained: Deferred.Deferred<void> | undefined;

  function acquire(maintenance = false) {
    generation++;
    if (maintenance) passes++;
    else active++;
    return () => {
      generation++;
      if (maintenance) passes--;
      else if (--active === 0) deadline = clock.monotonicTimeNanosUnsafe() + idleNanos;
      if (drained && !active && !passes) {
        Deferred.doneUnsafe(drained, Effect.void);
        drained = undefined;
      }
    };
  }

  const register = (probe: Effect.Effect<boolean>) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        probes.add(probe);
        generation++;
      }),
      () =>
        Effect.sync(() => {
          probes.delete(probe);
          generation++;
        }),
    );

  const check = Effect.gen(function* () {
    for (const probe of probes) {
      if (yield* probe) return true;
    }
    return false;
  });

  const awaitIdle = Effect.fn("ServerActivity.awaitIdle")(function* (close: () => void) {
    deadline = clock.monotonicTimeNanosUnsafe() + idleNanos;
    while (true) {
      if (active || passes) {
        drained = Deferred.makeUnsafe();
        yield* Deferred.await(drained);
        continue;
      }
      const remaining = deadline - clock.monotonicTimeNanosUnsafe();
      if (remaining > 0n) {
        yield* Effect.sleep(remaining);
        continue;
      }
      const snapshot = generation;
      const busy = yield* check.pipe(
        Effect.timeout("10 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("Idle check failed; keeping server active", { cause }).pipe(
            Effect.as(true),
          ),
        ),
      );
      // A connection or worker may have changed state while an asynchronous probe ran.
      if (snapshot !== generation) continue;
      if (busy) {
        deadline = clock.monotonicTimeNanosUnsafe() + idleNanos;
        continue;
      }
      stopping = true;
      close();
      return;
    }
  });
  return {
    acquire,
    register,
    awaitIdle,
    get stopping() {
      return stopping;
    },
  };
});

export class ServerActivity extends Context.Reference<Effect.Success<typeof make> | undefined>(
  "canicode/ServerActivity",
  { defaultValue: () => undefined },
) {}

export const register = <E>(probe: Effect.Effect<boolean, E>) =>
  Effect.flatMap(ServerActivity, (activity) =>
    activity ? activity.register(Effect.orDie(probe)) : Effect.void,
  );

export const layerDurableWork = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!(yield* ServerActivity)) return;
    const sql = yield* SqlClient.SqlClient;
    const scheduledWork = sql`enabled = 1 OR last_run_status = 'running'
      OR pending_outcome_message_id IS NOT NULL`;
    // An unreadable handoff must still prevent shutdown, but not prevent building the index.
    const pendingHandoff = sql`deleted_at IS NULL AND CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.handoff.state') IN ('pending', 'departing')
      ELSE 1 END`;
    // Migration 098 excludes unreadable rows, which cannot prove that background work is idle.
    const unreadableProvider = sql`NOT json_valid(payload_json)`;

    let indexed = false;
    const ensureIndexes = Effect.gen(function* () {
      if (indexed) return;
      // Only socket-activated servers need these indexes; build them before querying on a reader.
      yield* sql`CREATE INDEX IF NOT EXISTS scheduled_tasks_busy_idx
        ON scheduled_tasks(task_id) WHERE ${scheduledWork}`;
      yield* sql`CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pending_handoff_idx
        ON orchestration_v2_projection_threads(thread_id) WHERE ${pendingHandoff}`;
      yield* sql`CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_invalid_json_idx
        ON orchestration_v2_projection_provider_threads(thread_id) WHERE ${unreadableProvider}`;
      indexed = true;
    });

    // Keep startup alive on transient write failures, then build the indexes before polling.
    yield* ensureIndexes.pipe(
      Effect.catchTags({
        SqlError: (error) =>
          Effect.logWarning("Durable work index setup failed; retrying on idle checks", { error }),
      }),
    );

    const busy = sql<{ busy: number }>`
    SELECT (
      EXISTS (SELECT 1 FROM scheduled_tasks WHERE ${scheduledWork})
      OR EXISTS (SELECT 1 FROM scheduled_task_webhook_pending)
      OR EXISTS (SELECT 1 FROM autopilot_shift WHERE slot = 1
                 AND json_extract(payload_json, '$.snapshot.status') <> 'finished')
      OR EXISTS (SELECT 1 FROM workflow_runs WHERE ended_at IS NULL)
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
                 WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting'))
      OR EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox WHERE status IN ('pending', 'running'))
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending')
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads
                 WHERE CASE WHEN json_valid(payload_json)
                   THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                   ELSE 0 END)
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads WHERE ${unreadableProvider})
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads WHERE ${pendingHandoff})
    ) AS busy
  `;
    yield* register(
      ensureIndexes.pipe(
        Effect.andThen(NodeSqliteClient.readOnly(busy)),
        Effect.map((rows) => rows[0]?.busy !== 0),
      ),
    );
  }),
);

const hold =
  (maintenance: boolean) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(ServerActivity, (activity) => {
      if (!activity) return effect;
      // Fence new polling passes, not nested writes during graceful shutdown reconciliation.
      if (activity.stopping && maintenance) return Effect.never;
      return Effect.acquireUseRelease(
        Effect.sync(() => activity.acquire(maintenance)),
        () => effect,
        (release) => Effect.sync(release),
      );
    });

export const track = hold(false);
export const maintenance = hold(true);
