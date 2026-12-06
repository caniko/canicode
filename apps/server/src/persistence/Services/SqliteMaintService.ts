import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { EVENT_LOG_PRUNED_THROUGH } from "../OrchestrationEventStore.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../../orchestration-v2/ProjectionStore.ts";
import { reclaimSqlitePages } from "../reclaimSqlitePages.ts";
import {
  deletionClosure,
  failedResourceTeardown,
  openRemoteTask,
  readJson,
  retainedRunOwners,
  runOwnershipEdges,
} from "../ThreadRetention.ts";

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
    readonly hardDelete: SqliteMaintenance["hardDelete"];
    readonly maintain: () => Effect.Effect<boolean, SqliteMaintError>;
  }>
>()("t3/persistence/Services/SqliteMaintService/SqliteMaintBridge") {}

export class SqliteMaintService extends Context.Service<SqliteMaintService, SqliteMaintenance>()(
  "t3/persistence/Services/SqliteMaintService",
) {}

const encodeStringArrayJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const threadTables = [
  "provider_session_runtime",
  "projection_thread_messages",
  "projection_thread_sessions",
  "projection_thread_pull_requests",
  "projection_threads",
  "orchestration_v2_events",
  "orchestration_v2_command_receipts",
  "orchestration_v2_effect_outbox",
  "orchestration_v2_legacy_imports",
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages", // The DELETE trigger also removes FTS rowids.
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_run_attempts",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_turn_item_counts",
  "orchestration_v2_projection_thread_item_counts",
  "orchestration_v2_projection_provider_turns",
  "orchestration_v2_projection_provider_threads",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_checkpoints",
  "orchestration_v2_projection_checkpoint_scopes",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_thread_launch_workflows",
  "mcp_app_model_context",
  "agent_feedback",
  "pending_settle_scripts",
  "orchestration_v2_projection_threads",
] as const;

export const layer = Layer.effect(
  SqliteMaintService,
  Effect.gen(function* () {
    const bridge = yield* Effect.serviceOption(SqliteMaintBridge);
    const sql = yield* SqlClient.SqlClient;

    const hardDelete = Effect.fn("SqliteMaintService.hardDelete")(
      function* (threadId: ThreadId) {
        const [closure] = yield* sql<{
          readonly ids: string;
          readonly live: number;
          readonly malformed: number;
        }>`
          WITH RECURSIVE ${deletionClosure(sql, threadId)}
          SELECT json_group_array(t.thread_id) AS ids,
            count(*) FILTER (WHERE t.deleted_at IS NULL) AS live,
            count(*) FILTER (WHERE NOT json_valid(t.payload_json)
              OR (t.fork_run_ids_json IS NOT NULL AND NOT json_valid(t.fork_run_ids_json))) AS malformed
          FROM descendants JOIN orchestration_v2_projection_threads AS t ON t.thread_id = descendants.id
          HAVING count(*) > 0
        `;
        if (closure === undefined || closure.live > 0) return 0;
        if (closure.malformed > 0) {
          yield* Effect.logWarning("Retaining deleted thread with invalid ownership data", {
            threadId,
          });
          return 0;
        }
        const ids = sql`SELECT value FROM json_each(${closure.ids})`;
        const retained = yield* sql`
          WITH RECURSIVE ${runOwnershipEdges(sql)}, ${retainedRunOwners(sql)}
          SELECT 1 FROM retained_run_owners WHERE id IN (${ids})
          UNION ALL
          SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE thread_id IN (${ids}) AND (
            (status IN ('pending', 'queued', 'running')
              AND effect_type NOT IN ('thread-content.purge', 'thread-title.generate'))
            OR (status = 'failed' AND effect_type = 'attachment.cleanup')
          )
          UNION ALL
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id IN (${ids}) AND parent.thread_id NOT IN (${ids})
            AND parent.deleted_at IS NULL AND (task.status IN ('idle', 'pending', 'running', 'waiting')
              OR NOT json_valid(task.payload_json))
          UNION ALL
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          WHERE task.thread_id IN (${ids}) AND (${openRemoteTask(sql)})
          UNION ALL
          SELECT 1 FROM orchestration_v2_projection_checkpoint_scopes AS scope
          WHERE scope.thread_id IN (${ids}) AND NOT json_valid(scope.payload_json)
          UNION ALL
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          WHERE task.thread_id IN (${ids}) AND NOT json_valid(task.payload_json)
          LIMIT 1
        `;
        if (retained.length > 0) return 0;
        const worktreePath = readJson(sql, "t.payload_json", "$.worktreePath");
        const branch = readJson(sql, "t.payload_json", "$.branch");
        const cwd = readJson(sql, "scope.payload_json", "$.cwd");
        const resourceHold = sql`EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = t.thread_id AND ${failedResourceTeardown(sql)}
        )`;

        yield* sql`PRAGMA secure_delete = ON`;
        const search = yield* sql`
          SELECT 1 FROM sqlite_schema WHERE name = 'orchestration_v2_message_search'
        `;
        if (search.length > 0) {
          yield* sql`
            INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search, rank)
            VALUES ('secure-delete', 1)
          `;
        }

        // Git resources are swept outside SQLite. Keep only the identifiers needed to prove ownership.
        yield* sql`
          INSERT INTO deleted_thread_worktrees (thread_id, resource_key, workspace_root, ownership_json, teardown_failed)
          SELECT t.thread_id, json_array(p.workspace_root, ${worktreePath}, ${branch}),
            p.workspace_root, json_patch(json_object(
            'id', t.thread_id,
            'projectId', t.project_id,
            'branch', ${branch},
            'worktreePath', ${worktreePath},
            'lineage', ${readJson(sql, "t.payload_json", "$.lineage")}
          ), json_object('linkOrigin', ${readJson(sql, "t.payload_json", "$.linkOrigin")})),
            ${resourceHold}
          FROM orchestration_v2_projection_threads AS t
          JOIN projection_projects AS p ON p.project_id = t.project_id
          WHERE t.thread_id IN (${ids}) AND ${worktreePath} IS NOT NULL
          ON CONFLICT(thread_id, resource_key) DO UPDATE SET
            teardown_failed = MAX(teardown_failed, excluded.teardown_failed)
        `;
        yield* sql`
          INSERT INTO deleted_thread_checkpoint_refs (
            thread_id, resource_key, scope_id, worktree_path, workspace_root, cwd, teardown_failed
          )
          SELECT t.thread_id, json_array(scope.scope_id, ${worktreePath}, p.workspace_root, ${cwd}),
            coalesce(scope.scope_id, ''), ${worktreePath}, p.workspace_root, ${cwd}, ${resourceHold}
          FROM orchestration_v2_projection_threads AS t
          LEFT JOIN projection_projects AS p ON p.project_id = t.project_id
          LEFT JOIN orchestration_v2_projection_checkpoint_scopes AS scope ON scope.thread_id = t.thread_id
          WHERE t.thread_id IN (${ids}) AND (
            p.workspace_root IS NOT NULL OR ${worktreePath} IS NOT NULL OR ${cwd} IS NOT NULL
          )
          ON CONFLICT(thread_id, resource_key) DO UPDATE SET
            teardown_failed = MAX(teardown_failed, excluded.teardown_failed)
        `;
        yield* sql`INSERT OR IGNORE INTO deleted_thread_provider_logs SELECT value FROM json_each(${closure.ids})`;
        yield* sql`
          INSERT OR IGNORE INTO purged_legacy_threads (thread_id)
          SELECT thread_id FROM orchestration_v2_legacy_imports WHERE thread_id IN (${ids})
        `;
        // Prevent reconnects from replaying a range that no longer contains its deletion events.
        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
          )
          SELECT ${EVENT_LOG_PRUNED_THROUGH}, ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
            MAX(sequence), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id IN (${ids})
          HAVING MAX(sequence) IS NOT NULL
          ON CONFLICT(projection_name) DO UPDATE SET
            last_sequence = MAX(last_sequence, excluded.last_sequence), updated_at = excluded.updated_at
        `;
        let removed = 0;
        const countChanges = Effect.gen(function* () {
          const rows = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
          removed += rows[0]?.count ?? 0;
        });
        yield* sql`DELETE FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id IN (${ids})`;
        yield* countChanges;
        // Same-ID re-imports must not rerun old commands. A rejected replay uses only its status.
        yield* sql`UPDATE orchestration_command_receipts
          SET aggregate_id = 'purged', command_type = 'purged',
            accepted_at = '1970-01-01T00:00:00.000Z', result_sequence = 0, error = NULL
          WHERE aggregate_kind = 'thread' AND aggregate_id IN (${ids})
            AND status = 'rejected'`;
        yield* sql`DELETE FROM orchestration_command_receipts
          WHERE aggregate_kind = 'thread' AND aggregate_id IN (${ids}) AND command_type = 'legacy'`;
        yield* countChanges;
        yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE thread_id IN (${ids})`;
        yield* countChanges;
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET child_thread_id = NULL, payload_json = CASE WHEN json_valid(payload_json)
            THEN json_set(payload_json, '$.childThreadId', NULL) ELSE payload_json END
          WHERE child_thread_id IN (${ids})`;
        yield* sql`DELETE FROM orchestration_v2_projection_context_transfers WHERE source_thread_id IN (${ids}) OR target_thread_id IN (${ids})`;
        yield* countChanges;
        yield* sql`UPDATE workflow_steps SET thread_id = NULL, turn_id = NULL
          WHERE thread_id IN (${ids}) AND environment_id IS NULL`;
        yield* sql`DELETE FROM workflow_run_references WHERE kind = 'thread' AND key IN (${ids})`;
        yield* sql`UPDATE workflow_runs
          SET subject_kind = NULL, subject_key = NULL, subject_url = NULL, subject_json = NULL
          WHERE subject_kind = 'thread' AND subject_key IN (${ids})`;
        const schedules = sql`SELECT task_id FROM scheduled_tasks WHERE thread_id IN (${ids})`;
        for (const table of [
          "scheduled_task_webhook_deliveries",
          "scheduled_task_webhook_relay_deliveries",
          "scheduled_task_webhook_replay_keys",
          "scheduled_task_webhook_pending",
        ]) {
          yield* sql`DELETE FROM ${sql(table)} WHERE task_id IN (${schedules})`;
          yield* countChanges;
        }
        yield* sql`DELETE FROM scheduled_tasks WHERE thread_id IN (${ids})`;
        yield* countChanges;
        yield* sql`UPDATE scheduled_tasks
          SET pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
          WHERE pending_outcome_thread_id IN (${ids})`;

        const removedBindings = yield* sql<{ readonly provider_session_id: string }>`
          DELETE FROM orchestration_v2_projection_provider_session_bindings WHERE thread_id IN (${ids})
          RETURNING provider_session_id
        `;
        removed += removedBindings.length;
        const affectedSessionIdsJson = yield* encodeStringArrayJson(
          removedBindings.map(({ provider_session_id }) => provider_session_id),
        );
        const affected = sql`SELECT value FROM json_each(${affectedSessionIdsJson})`;
        const remainingOwner = sql`coalesce(
          (SELECT MIN(binding.thread_id) FROM orchestration_v2_projection_provider_session_bindings AS binding
            WHERE binding.provider_session_id = session.provider_session_id),
          (SELECT MIN(provider_thread.thread_id)
            FROM orchestration_v2_projection_provider_threads AS provider_thread
            WHERE provider_thread.provider_session_id = session.provider_session_id
              AND provider_thread.thread_id NOT IN (${ids}))
        )`;
        const affectedOwner = sql`(thread_id IN (${ids}) OR (thread_id IS NULL AND provider_session_id IN (${affected})))`;
        yield* sql`UPDATE orchestration_v2_projection_provider_sessions AS session
          SET thread_id = (${remainingOwner})
          WHERE ${affectedOwner} AND (${remainingOwner}) IS NOT NULL`;
        yield* sql`DELETE FROM orchestration_v2_projection_provider_sessions AS session
          WHERE ${affectedOwner} AND (${remainingOwner}) IS NULL`;
        yield* countChanges;
        for (const table of threadTables) {
          yield* sql`DELETE FROM ${sql(table)} WHERE thread_id IN (${ids})`;
          yield* countChanges;
        }
        if (search.length > 0) {
          yield* sql`INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
            VALUES ('optimize')`;
        }
        return removed;
      },
      sql.withTransaction,
      Effect.mapError((cause) => new SqliteMaintError({ operation: "hard-delete", cause })),
    );
    const maintain = Effect.fn("SqliteMaintService.maintain")(
      function* () {
        if (Option.isSome(bridge) && bridge.value.maintain && (yield* bridge.value.maintain())) {
          return;
        }
        yield* reclaimSqlitePages(sql, 256);
      },
      Effect.mapError((cause) => new SqliteMaintError({ operation: "maintain", cause })),
    );
    return SqliteMaintService.of({
      hardDelete: Option.getOrUndefined(bridge)?.hardDelete ?? hardDelete,
      maintain,
    });
  }),
);
