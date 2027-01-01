import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const createExecutionRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Nodes and events identify their owner by run_id alone.
  yield* sql`
    CREATE TABLE IF NOT EXISTS execution_runs (
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      prepared_plan_id TEXT NOT NULL,
      base_branch_ref TEXT NOT NULL,
      max_concurrency INTEGER NOT NULL,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (project_id, run_id),
      UNIQUE (project_id, request_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_execution_runs_list
    ON execution_runs (project_id, created_at DESC, run_id DESC)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS execution_run_nodes (
      run_id TEXT NOT NULL REFERENCES execution_runs (run_id) ON DELETE CASCADE,
      plan_thread_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      PRIMARY KEY (run_id, plan_thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS execution_run_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES execution_runs (run_id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_execution_run_events_replay
    ON execution_run_events (run_id, seq)
  `;
});

export default createExecutionRuns;
