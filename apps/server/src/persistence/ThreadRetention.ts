import type * as SqlClient from "effect/sql/SqlClient";

// A CASE guards the function itself: SQLite may reorder WHERE predicates.
export const readJson = (sql: SqlClient.SqlClient, column: string, key: string) => {
  const json = sql(column);
  return sql`CASE WHEN json_valid(${json}) THEN json_extract(${json}, ${key}) END`;
};

// v133 deleted the journal only after Hub acknowledged, but before clearing the task.
export const restoreTaskOnlyFleetixClaims = (sql: SqlClient.SqlClient) => sql`
  INSERT INTO fleetix_claim_journal (claim_id, parent_thread_id, host, holder, hub_acknowledged, release_attempted)
  SELECT ${readJson(sql, "payload_json", "$.remoteChild.fleetixClaim.id")}, thread_id,
    ${readJson(sql, "payload_json", "$.remoteChild.fleetixClaim.host")},
    ${readJson(sql, "payload_json", "$.remoteChild.fleetixClaim.holder")}, 1, 1
  FROM orchestration_v2_projection_subagents
  WHERE ${readJson(sql, "payload_json", "$.remoteChild.fleetixClaim.id")} IS NOT NULL
  ON CONFLICT(claim_id) DO NOTHING
`;

export const deletionClosure = (sql: SqlClient.SqlClient, threadId: string) => sql`
  deletion_edges(parent_id, child_id) AS MATERIALIZED (
    SELECT thread_id, child_thread_id FROM orchestration_v2_projection_subagents
    WHERE child_thread_id IS NOT NULL
    UNION ALL
    SELECT ${readJson(sql, "t.payload_json", "$.lineage.parentThreadId")}, t.thread_id
    FROM orchestration_v2_projection_threads AS t
    WHERE ${readJson(sql, "t.payload_json", "$.lineage.relationshipToParent")} = 'subagent'
       OR ${readJson(sql, "t.payload_json", "$.lineage.sideChat")} = 1
  ),
  descendants(id) AS (
    SELECT ${threadId}
    UNION
    SELECT child.thread_id FROM descendants
    JOIN deletion_edges ON parent_id = descendants.id
    JOIN orchestration_v2_projection_threads AS child ON child.thread_id = child_id
  )
`;

// The ordinal is the last run the holder can read. A pending transfer can still need the
// source context, so keep its resources until the transfer is settled.
export const runOwnershipEdges = (sql: SqlClient.SqlClient) => sql`
  run_ownership(holder, owner, through_ordinal) AS MATERIALIZED (
    SELECT fork.thread_id, ${readJson(sql, "fork.payload_json", "$.forkedFrom.threadId")},
      coalesce(run.ordinal, ${Number.MAX_SAFE_INTEGER})
    FROM orchestration_v2_projection_threads AS fork
    LEFT JOIN orchestration_v2_projection_runs AS run
      ON run.run_id = ${readJson(sql, "fork.payload_json", "$.forkedFrom.runId")}
    WHERE ${readJson(sql, "fork.payload_json", "$.forkedFrom.type")} = 'run'
    UNION ALL
    SELECT fork.thread_id, run.thread_id, run.ordinal
    FROM orchestration_v2_projection_threads AS fork
    JOIN json_each(CASE WHEN json_valid(fork.fork_run_ids_json) THEN fork.fork_run_ids_json END) AS member
    JOIN orchestration_v2_projection_runs AS run ON run.run_id = member.value
    WHERE fork.thread_id <> run.thread_id
    UNION ALL
    SELECT target_thread_id, source_thread_id, ${Number.MAX_SAFE_INTEGER}
    FROM orchestration_v2_projection_context_transfers
    WHERE type = 'merge_back' AND status = 'pending'
  )
`;

export const retainedRunOwners = (sql: SqlClient.SqlClient) => sql`
  retained_run_owners(id) AS (
    SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
    UNION
    SELECT owner FROM retained_run_owners JOIN run_ownership ON holder = id
    WHERE owner IS NOT NULL
  )
`;

export const openRemoteTask = (sql: SqlClient.SqlClient) => sql`
  task.origin = 'app_owned' AND task.child_thread_id IS NULL
  AND CASE WHEN json_valid(task.payload_json) THEN
    json_type(task.payload_json, '$.remoteChild') = 'object'
    AND (
      json_type(task.payload_json, '$.result') = 'null'
      OR json_type(task.payload_json, '$.remoteChild.fleetixClaim') = 'object'
      OR (json_type(task.payload_json, '$.remoteChild.stopUnavailable') IS NOT 'true'
        AND (
          (task.status IN ('cancelled', 'interrupted')
            AND json_type(task.payload_json, '$.remoteChild.stoppedThere') IS NOT 'true')
          OR json_type(task.payload_json, '$.remoteChild.stoppedThere') = 'false'
        ))
    )
  END
`;

export const failedResourceTeardown = (sql: SqlClient.SqlClient) => sql`
  effect.status = 'failed'
  AND effect.effect_type IN ('provider-session.detach', 'terminal.cleanup', 'preview.cleanup')
`;
