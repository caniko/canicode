import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { CanicodeNativeClient } from "../../native/CanicodeNativeClient.ts";
import { EVENT_LOG_PRUNED_THROUGH } from "../OrchestrationEventStore.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../../orchestration-v2/ProjectionStore.ts";
import { reclaimSqlitePages } from "../reclaimSqlitePages.ts";
import recipe from "../../../../../native/canicode-native/src/hard-delete-thread.json" with { type: "json" };

export class SqliteMaintError extends Schema.TaggedError<SqliteMaintError>()("SqliteMaintError", {
  operation: Schema.Literals(["hard-delete", "maintain"]),
  cause: Schema.Defect(),
}) {}

interface SqliteMaintenance {
  /** Atomically delete an eligible tombstone and its descendants, or return 0 if retained. */
  readonly hardDelete: (threadId: ThreadId) => Effect.Effect<number, SqliteMaintError>;
  /** Reclaim a bounded number of pages; the SQLite client owns WAL checkpointing. */
  readonly maintain: () => Effect.Effect<void, SqliteMaintError>;
}

export class SqliteMaintBridge extends Context.Service<
  SqliteMaintBridge,
  Partial<{
    readonly hardDelete: (
      threadId: ThreadId,
    ) => Effect.Effect<number | undefined, SqliteMaintError>;
    readonly maintain: () => Effect.Effect<boolean, SqliteMaintError>;
  }>
>()("t3/persistence/Services/SqliteMaintService/SqliteMaintBridge") {}

const MAX_SCRUB_ROUNDS = 4;
const MAX_SCRUB_CALLS = 500;
const MAX_SCRUB_STEPS_PER_CALL = 32;

export const makeNativeSqliteMaintBridge = Effect.fn("makeNativeSqliteMaintBridge")(function* (
  dbPath: string,
  native: Pick<
    CanicodeNativeClient["Service"],
    "health" | "sqliteHardDeleteThread" | "sqliteVacuum"
  > &
    Partial<Pick<CanicodeNativeClient["Service"], "sqliteScrubSearch">>,
) {
  const capabilities = yield* Effect.cached(
    native.health().pipe(Effect.catchTags({ NativeError: () => Effect.undefined })),
  );
  return SqliteMaintBridge.of({
    hardDelete: Effect.fn("SqliteMaintBridge.hardDelete")(
      function* (threadId: ThreadId) {
        const health = yield* capabilities;
        if (health?.sqliteHardDeleteThread !== true) return undefined;
        const result = yield* native.sqliteHardDeleteThread({
          dbPath,
          threadId,
          pruneProjection: EVENT_LOG_PRUNED_THROUGH,
          schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
        });
        if (result.invalidOwnership) {
          yield* Effect.logWarning("Retaining deleted thread with invalid ownership data", {
            threadId,
          });
        }
        if (
          result.searchNeedsScrub === true &&
          health.sqliteScrubSearch === true &&
          native.sqliteScrubSearch !== undefined
        ) {
          let rounds = 0;
          for (let call = 0; call < MAX_SCRUB_CALLS; call++) {
            const step = yield* native.sqliteScrubSearch({
              dbPath,
              allowNewRound: rounds < MAX_SCRUB_ROUNDS,
            });
            if (step.startedRound) rounds += 1;
            if (step.done) break;
            yield* Effect.yieldNow;
          }
        }
        return result.removed;
      },
      Effect.mapError((cause) => new SqliteMaintError({ operation: "hard-delete", cause })),
    ),
    maintain: Effect.fn("SqliteMaintBridge.maintain")(
      function* () {
        const health = yield* capabilities;
        if (health?.sqliteVacuum !== true) return false;
        yield* native.sqliteVacuum({ dbPath });
        return true;
      },
      Effect.mapError((cause) => new SqliteMaintError({ operation: "maintain", cause })),
    ),
  });
});

export class SqliteMaintService extends Context.Service<SqliteMaintService, SqliteMaintenance>()(
  "t3/persistence/Services/SqliteMaintService",
) {}

const encodeStringArrayJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

interface CompiledStatement {
  readonly sql: string;
  readonly params: ReadonlyArray<string>;
  readonly counted: boolean;
}

const compile = ({
  sql,
  params = [],
  counted = false,
}: {
  readonly sql: ReadonlyArray<string>;
  readonly params?: ReadonlyArray<string>;
  readonly counted?: boolean;
}): CompiledStatement => ({ sql: sql.join("\n"), params, counted });
const closureStatement = compile(recipe.closure);
const retainedStatement = compile(recipe.retained);
const secureDelete = compile(recipe.enableSecureDelete);
const searchExists = compile(recipe.searchExists);
const searchHasIndexedMessages = compile(recipe.searchHasIndexedMessages);
const searchHasPendingDeletes = compile(recipe.searchHasPendingDeletes);
const secureSearch = compile(recipe.enableSecureSearch);
const beforeBindings = recipe.beforeBindings.map(compile);
const removeBindings = compile(recipe.removeBindings);
const afterBindings = recipe.afterBindings.map(compile);
const mergeSearchStart = compile(recipe.mergeSearchStart);
const mergeSearchContinue = compile(recipe.mergeSearchContinue);

export const layer = Layer.effect(
  SqliteMaintService,
  Effect.gen(function* () {
    const bridge = Option.getOrUndefined(yield* Effect.serviceOption(SqliteMaintBridge));
    const sql = yield* SqlClient.SqlClient;

    const scrubSearchFallback = Effect.fn("SqliteMaintService.scrubSearchFallback")(function* () {
      const totalChanges = () =>
        sql<{ readonly count: number }>`SELECT total_changes() AS count`.pipe(
          Effect.map((rows) => rows[0]?.count ?? 0),
        );
      let rounds = 0;
      let ensuredSecureSearch = false;
      for (let step = 0; step < MAX_SCRUB_CALLS * MAX_SCRUB_STEPS_PER_CALL; step++) {
        const outcome = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe(secureDelete.sql);
            if (!ensuredSecureSearch) {
              yield* sql.unsafe(secureSearch.sql);
              ensuredSecureSearch = true;
            }
            const before = yield* totalChanges();
            yield* sql.unsafe(mergeSearchContinue.sql);
            if ((yield* totalChanges()) - before > 1) {
              return { done: false, startedRound: false };
            }
            const hasPending = (yield* sql.unsafe(searchHasPendingDeletes.sql)).length > 0;
            if (!hasPending || rounds >= MAX_SCRUB_ROUNDS) {
              return { done: true, startedRound: false };
            }
            const beforeStart = yield* totalChanges();
            yield* sql.unsafe(mergeSearchStart.sql);
            const started = (yield* totalChanges()) - beforeStart > 1;
            return { done: !started, startedRound: started };
          }),
        );
        if (outcome.startedRound) rounds += 1;
        if (outcome.done) break;
        yield* Effect.yieldNow;
      }
    });

    const hardDeleteFallback = Effect.fn("SqliteMaintService.hardDeleteFallback")(
      function* (threadId: ThreadId) {
        const outcome = yield* sql.withTransaction(
          Effect.gen(function* () {
            const bindings: Record<string, string | number> = {
              threadId,
              pruneProjection: EVENT_LOG_PRUNED_THROUGH,
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            };
            const run = <Row extends object>(statement: CompiledStatement) =>
              sql.unsafe<Row>(
                statement.sql,
                statement.params.map((name) => bindings[name]),
              );
            const [closure] = yield* run<{
              ids: string;
              live: number;
              malformed: number;
              unsettledLaunch: number;
            }>(closureStatement);
            if (closure === undefined || closure.live > 0 || closure.unsettledLaunch > 0) {
              return { removed: 0, searchNeedsScrub: false };
            }
            if (closure.malformed > 0) {
              yield* Effect.logWarning("Retaining deleted thread with invalid ownership data", {
                threadId,
              });
              return { removed: 0, searchNeedsScrub: false };
            }
            bindings.threadIds = closure.ids;
            if ((yield* run(retainedStatement)).length > 0) {
              return { removed: 0, searchNeedsScrub: false };
            }

            yield* run(secureDelete);
            const hasSearch = (yield* run(searchExists)).length > 0;
            const searchNeedsScrub = hasSearch && (yield* run(searchHasIndexedMessages)).length > 0;
            if (searchNeedsScrub) yield* run(secureSearch);
            let removed = 0;
            const execute = Effect.fnUntraced(function* (
              statements: ReadonlyArray<CompiledStatement>,
            ) {
              for (const statement of statements) {
                yield* run(statement);
                if (statement.counted) {
                  const rows = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
                  removed += rows[0]?.count ?? 0;
                }
              }
            });
            yield* execute(beforeBindings);
            const detached = yield* run<{ provider_session_id: string }>(removeBindings);
            removed += detached.length;
            bindings.providerSessionIds = yield* encodeStringArrayJson(
              detached.map((row) => row.provider_session_id),
            );
            yield* execute(afterBindings);
            return { removed, searchNeedsScrub };
          }),
        );
        if (outcome.searchNeedsScrub) {
          yield* scrubSearchFallback();
        }
        return outcome.removed;
      },
      Effect.mapError((cause) => new SqliteMaintError({ operation: "hard-delete", cause })),
    );
    const maintain = Effect.fn("SqliteMaintService.maintain")(
      function* () {
        if (bridge?.maintain && (yield* bridge.maintain())) {
          return;
        }
        yield* reclaimSqlitePages(sql, 256);
      },
      Effect.mapError((cause) => new SqliteMaintError({ operation: "maintain", cause })),
    );
    return SqliteMaintService.of({
      hardDelete: Effect.fn("SqliteMaintService.hardDelete")(function* (threadId) {
        const native = bridge?.hardDelete ? yield* bridge.hardDelete(threadId) : undefined;
        return native ?? (yield* hardDeleteFallback(threadId));
      }),
      maintain,
    });
  }),
);
