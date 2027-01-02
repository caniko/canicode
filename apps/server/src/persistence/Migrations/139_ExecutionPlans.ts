import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS execution_plan_role_defaults (
      project_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      roles_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS prepared_execution_plans (
      project_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      format_version INTEGER NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      compiled_json TEXT NOT NULL,
      prepared_at TEXT NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY (project_id, plan_id),
      UNIQUE (project_id, request_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_prepared_execution_plans_list
    ON prepared_execution_plans (project_id, prepared_at DESC, plan_id DESC)
  `;
});
