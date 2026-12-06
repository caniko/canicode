import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const reclaimSqlitePages = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  pageBudget: number,
) {
  const [mode] = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  if (mode?.auto_vacuum !== 2) return 0;
  let page = 0;
  // The driver steps once per statement, even when SQLite can reclaim more pages.
  for (; page < pageBudget; page++) {
    const [free] = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
    if (!free?.freelist_count) break;
    yield* sql`PRAGMA incremental_vacuum(1)`;
    yield* Effect.yieldNow;
  }
  return page;
});
