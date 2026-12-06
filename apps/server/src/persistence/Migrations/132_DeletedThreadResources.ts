import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE deleted_thread_worktrees (
      thread_id TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      ownership_json TEXT NOT NULL,
      teardown_failed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, resource_key)
    )
  `;
  yield* sql`
    CREATE TABLE deleted_thread_checkpoint_refs (
      thread_id TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      worktree_path TEXT,
      workspace_root TEXT,
      cwd TEXT,
      teardown_failed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, resource_key)
    )
  `;
  yield* sql`
    CREATE TABLE deleted_thread_provider_logs (thread_id TEXT PRIMARY KEY)
  `;
  yield* sql`
    CREATE TABLE purged_legacy_threads (thread_id TEXT PRIMARY KEY)
  `;
});
