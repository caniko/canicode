import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE composer_drafts (
      draft_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('thread', 'new')),
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      origin_client_id TEXT NOT NULL,
      deleted_at_ms INTEGER,
      deleted_reason TEXT CHECK (deleted_reason IS NULL OR deleted_reason IN ('executed', 'deleted')),
      promoted_to_json TEXT CHECK (promoted_to_json IS NULL OR json_valid(promoted_to_json)),
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      attachment_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachment_ids_json))
    )
  `;
  yield* sql`
    CREATE INDEX idx_composer_drafts_env_thread
      ON composer_drafts (environment_id, thread_id)
      WHERE deleted_at_ms IS NULL
  `;
  yield* sql`
    CREATE INDEX idx_composer_drafts_deleted_at
      ON composer_drafts (deleted_at_ms)
      WHERE deleted_at_ms IS NOT NULL
  `;
});
