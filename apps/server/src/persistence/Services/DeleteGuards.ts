import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { readJson } from "../ThreadRetention.ts";

const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

// Thread deletion cascades through subagent and side-chat lineage edges. Resolve those on the
// caller's transaction so a guard sees the exact closure the mutation will touch.
export const threadDeletionClosure = Effect.fn("DeleteGuards.threadDeletionClosure")(function* (
  db: SqlClient.SqlClient,
  threadIds: ReadonlyArray<string>,
) {
  if (threadIds.length === 0) return [];
  const ids = yield* encodeIds(threadIds);
  const rows = yield* db<{ readonly threadId: string }>`
    WITH RECURSIVE
      roots(id) AS (SELECT value FROM json_each(${ids})),
      deletion_edges(parent_id, child_id) AS MATERIALIZED (
        SELECT thread_id, child_thread_id FROM orchestration_v2_projection_subagents
        WHERE child_thread_id IS NOT NULL
        UNION ALL
        SELECT ${readJson(db, "t.payload_json", "$.lineage.parentThreadId")}, t.thread_id
        FROM orchestration_v2_projection_threads AS t
        WHERE ${readJson(db, "t.payload_json", "$.lineage.relationshipToParent")} = 'subagent'
           OR ${readJson(db, "t.payload_json", "$.lineage.sideChat")} = 1
      ),
      descendants(id) AS (
        SELECT id FROM roots
        UNION
        SELECT edge.child_id FROM descendants
        JOIN deletion_edges AS edge ON edge.parent_id = descendants.id
        JOIN orchestration_v2_projection_threads AS child ON child.thread_id = edge.child_id
      )
    SELECT id AS "threadId" FROM descendants
  `;
  return rows.map((row) => row.threadId);
});

// Run on the deleting transaction's writer. Rust owns the payloads and all lifecycle states.
export const hasProtectedProjectP5Rows = Effect.fn("DeleteGuards.hasProtectedProjectP5Rows")(
  function* (db: SqlClient.SqlClient, projectId: string) {
    const rows = yield* db`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM canicode_invocations WHERE project_id = ${projectId})
                  OR EXISTS (SELECT 1 FROM execution_runs WHERE project_id = ${projectId})
    `;
    return rows.length !== 0;
  },
);

export const hasProtectedThreadP5Rows = Effect.fn("DeleteGuards.hasProtectedThreadP5Rows")(
  function* (db: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) {
    if (threadIds.length === 0) return false;
    // The full closure can exceed SQLite's bound-parameter limit.
    const ids = yield* encodeIds(threadIds);
    const rows = yield* db`
      SELECT 1 WHERE EXISTS (
        SELECT 1 FROM canicode_invocations
        WHERE scope_kind = 'thread' AND scope_id IN (SELECT value FROM json_each(${ids}))
      ) OR EXISTS (
        SELECT 1 FROM canicode_execution_evidence
        WHERE child_thread_id IN (SELECT value FROM json_each(${ids}))
      )
    `;
    return rows.length !== 0;
  },
);
