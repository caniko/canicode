import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { CanicodeNativeClient } from "../../native/CanicodeNativeClient.ts";
import * as Sqlite from "../Sqlite.ts";
import {
  layer,
  makeNativeSqliteMaintBridge,
  SqliteMaintBridge,
  SqliteMaintService,
} from "./SqliteMaintService.ts";
import recipe from "../../../../../native/canicode-native/src/hard-delete-thread.json" with { type: "json" };

const parent = ThreadId.make("privacy-parent");
const child = "privacy-child";
const grandchild = "privacy-grandchild";
const unrelated = "separate-thread";
const now = "2026-08-01T12:00:00.000Z";

it.effect.each([
  { engine: "SQLite fallback", native: false },
  ...(process.env.CANICODE_TEST_NATIVE === "1" ? [{ engine: "Rust sidecar", native: true }] : []),
])(
  "$engine hard-deletes both descendant link forms and reclaims pages in a migrated WAL database",
  ({ native }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const dbPath = path.join(directory, "statev2.sqlite");
      const database = Sqlite.layerFromPath(dbPath);
      const maintenanceLayer = layer.pipe(
        Layer.provide(
          Layer.effect(
            SqliteMaintBridge,
            Effect.gen(function* () {
              const client = native
                ? yield* CanicodeNativeClient.make()
                : yield* CanicodeNativeClient;
              if (native) assert.isTrue((yield* client.health()).sqliteHardDeleteThread);
              return yield* makeNativeSqliteMaintBridge(dbPath, client);
            }),
          ).pipe(Layer.provide(CanicodeNativeClient.layerDisabled)),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* SqliteMaintService;
        yield* sql`INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES ('project', 'Project', '/repo', '[]', ${now}, ${now})`;
        for (const id of [parent, child, grandchild, unrelated]) {
          const payload = JSON.stringify(
            id === grandchild
              ? { lineage: { relationshipToParent: "subagent", parentThreadId: child } }
              : {},
          );
          yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${now}, ${now},
            ${id === parent ? now : null}, ${payload}
          )
        `;
          yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (${id}, 'thread', ${id}, 1, 'thread.created', ${now}, 'system', '{}', '{}', 2)
        `;
          yield* sql`
          INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
          VALUES (${id}, ${id}, 'thread.created', ${now}, '{}')
        `;
          yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, role, text, is_streaming, created_at, updated_at
          ) VALUES (${id}, ${id}, 'assistant', ${id}, 0, ${now}, ${now})
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (${id}, ${id}, 'assistant', 0, ${now}, ${now}, json_object('text', ${id}))
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (${id}, ${id}, 1, 'assistant_message', 'completed', ${now}, '{}')
        `;
        }
        // Simulate a state file indexed before deleted and nested threads were excluded from search.
        yield* sql`
          INSERT INTO orchestration_v2_message_search (rowid, text)
          SELECT message.rowid, message.thread_id || CASE WHEN message.thread_id = ${parent}
            THEN ' qzj' ELSE '' END
          FROM orchestration_v2_projection_messages AS message
          WHERE message.rowid NOT IN (SELECT rowid FROM orchestration_v2_message_search)
        `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin,
          status, updated_at, payload_json
        ) VALUES ('task', ${parent}, 'node', 'codex', ${child}, 'app_owned', 'completed', ${now}, '{}')
      `;
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        assert.deepEqual(
          yield* sql`SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${child}`,
          [{ deleted_at: null }],
        );
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${now}
          WHERE thread_id IN (${child}, ${grandchild})`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json
          ) VALUES ('surviving-task', ${unrelated}, 'node', 'codex', ${child}, 'app_owned',
            'completed', ${now}, json_object('childThreadId', ${child}, 'result', 'done'))
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, updated_at, payload_json
          ) VALUES ('shared', ${parent}, 'codex', 'idle', ${now}, '{}'),
            ('exclusive', ${child}, 'codex', 'stopped', ${now}, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES
            ('shared', ${parent}), ('shared', ${unrelated}), ('exclusive', ${child})
        `;
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, last_run_status, run_count,
            pending_outcome_thread_id, pending_outcome_message_id
          )
          SELECT value, value, 'prompt', 1, '{}', 'project', value, '{}', '{}', 'full-access', 'default',
            'user', 'web', ${now}, ${now}, 'idle', 0, ${grandchild}, 'outcome'
          FROM json_each(json_array(${child}, ${unrelated}))
        `;
        yield* sql`INSERT INTO scheduled_task_webhook_relay_deliveries VALUES
          ('deleted-delivery', ${child}, ${now}), ('surviving-delivery', ${unrelated}, ${now})`;
        yield* sql`
          INSERT INTO workflow_runs (
            run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at,
            subject_kind, subject_key, subject_json
          ) VALUES ('workflow-run', 'workflow', 1, 'engine', 'key', 'title', 'running',
            ${now}, ${now}, 'thread', ${child}, json_object('threadId', ${child}))
        `;
        yield* sql`
          INSERT INTO workflow_steps (
            run_id, name, kind, status, started_at, thread_id, turn_id, environment_id
          ) VALUES ('workflow-run', 'local', 'agent', 'completed', ${now}, ${child}, 'turn', NULL),
            ('workflow-run', 'remote', 'agent', 'completed', ${now}, ${child}, 'remote-turn', 'remote')
        `;
        yield* sql`
          INSERT INTO workflow_run_references VALUES (
            'workflow-run', 'thread', ${child}, json_object('threadId', ${child}),
            'child title', NULL, NULL, '[]', 'step', ${now}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
            available_at, created_at, updated_at
          ) VALUES ('failed-turn', 'command', ${child}, 'provider-turn.start', '{}', 'failed', 3,
            ${now}, ${now}, ${now})
        `;
        yield* sql`INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
          available_at, created_at, updated_at
        ) VALUES ('failed-teardown', 'command', ${grandchild}, 'terminal.cleanup', '{"old":"content"}',
          'failed', 3, ${now}, ${now}, ${now})`;
        // A fork can retain a run through its frozen membership even without a direct source pointer.
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('borrowed-run', ${grandchild}, 1, 'codex', 'completed', ${now}, '{}')
      `;
        yield* sql`
        UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = '["borrowed-run"]'
        WHERE thread_id = ${unrelated}
      `;
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        yield* sql`
        UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = NULL
        WHERE thread_id = ${unrelated}
      `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json
          ) VALUES ('pending-back', ${grandchild}, ${unrelated}, 'merge_back', 'pending', ${now}, '{}')
        `;
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        yield* sql`UPDATE orchestration_v2_projection_context_transfers
          SET status = 'applied' WHERE context_transfer_id = 'pending-back'`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
          ) VALUES ('remote-task', ${parent}, 'node', 'codex', 'app_owned', 'cancelled',
            ${now}, '{"result":{"status":"cancelled"},"remoteChild":{"stoppedThere":false}}')
        `;
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET payload_json = json_set(payload_json, '$.remoteChild.stoppedThere', json('true'))
          WHERE subagent_id = 'remote-task'`;
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET payload_json = json_set(payload_json, '$.remoteChild.fleetixClaim',
            json('{"id":"claim-1","host":"nomad","holder":"test","confirmedStopped":true}'))
          WHERE subagent_id = 'remote-task'`;
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET payload_json = json_remove(payload_json, '$.remoteChild.fleetixClaim')
          WHERE subagent_id = 'remote-task'`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = '[malformed' WHERE thread_id = ${child}`;
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = NULL WHERE thread_id = ${child}`;
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = '{malformed', fork_run_ids_json = '[malformed' WHERE thread_id = ${unrelated}`;
        yield* sql`CREATE TABLE reclaimable (data BLOB)`;
        yield* sql`INSERT INTO reclaimable VALUES (zeroblob(1048576))`;
        yield* sql`DROP TABLE reclaimable`;
        const freePages = sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`.pipe(
          Effect.map((rows) => rows[0]!.freelist_count),
        );
        const indexed = sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_message_search
        WHERE orchestration_v2_message_search MATCH 'privacy'
      `.pipe(Effect.map((rows) => rows[0]!.count));
        const shadowPostings = sql<{ readonly count: number }>`
          SELECT count(*) AS count FROM orchestration_v2_message_search_data
          WHERE instr(block, CAST('qzj' AS BLOB)) > 0
        `.pipe(Effect.map((rows) => rows[0]!.count));
        assert.isAbove(yield* shadowPostings, 0);
        assert.isAbove(yield* indexed, 0);
        yield* sql`
          INSERT INTO orchestration_v2_thread_launch_workflows (
            command_id, thread_id, project_id, status, title, created_at, updated_at
          ) VALUES ('launch', ${grandchild}, 'project', 'running', 'Launch', ${now}, ${now})
        `;
        const readRetainedEvents = sql`
          SELECT stream_id FROM orchestration_events ORDER BY sequence
        `;
        const readBoundary = sql`
          SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = 'event-log-pruned-through'
        `;
        const eventsBefore = yield* readRetainedEvents;
        const boundaryBefore = yield* readBoundary;
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        assert.deepEqual(yield* readRetainedEvents, eventsBefore);
        assert.deepEqual(yield* readBoundary, boundaryBefore);
        assert.deepEqual(yield* sql`SELECT status FROM orchestration_v2_thread_launch_workflows`, [
          { status: "running" },
        ]);
        yield* sql`UPDATE orchestration_v2_thread_launch_workflows SET status = 'completed'`;
        assert.isAbove(yield* maintenance.hardDelete(parent), 0);
        assert.deepEqual(yield* sql`SELECT * FROM orchestration_v2_thread_launch_workflows`, []);
        assert.equal(yield* indexed, 0);
        assert.equal(yield* shadowPostings, 0);
        assert.deepEqual(
          yield* sql`SELECT thread_id, teardown_failed FROM deleted_thread_checkpoint_refs ORDER BY thread_id`,
          [
            { thread_id: child, teardown_failed: 0 },
            { thread_id: grandchild, teardown_failed: 1 },
            { thread_id: parent, teardown_failed: 0 },
          ],
        );
        assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
        assert.deepEqual(
          yield* sql`SELECT message.thread_id FROM orchestration_v2_message_search
          JOIN orchestration_v2_projection_messages AS message ON message.rowid = orchestration_v2_message_search.rowid
          WHERE orchestration_v2_message_search MATCH 'separate'`,
          [{ thread_id: unrelated }],
        );
        for (const [table, column] of [
          ["orchestration_events", "stream_id"],
          ["orchestration_v2_events", "thread_id"],
          ["orchestration_v2_projection_threads", "thread_id"],
          ["projection_thread_messages", "thread_id"],
          ["orchestration_v2_projection_messages", "thread_id"],
          ["orchestration_v2_projection_turn_items", "thread_id"],
          ["orchestration_v2_projection_turn_item_counts", "thread_id"],
          ["orchestration_v2_projection_thread_item_counts", "thread_id"],
        ]) {
          assert.deepEqual(yield* sql`SELECT ${sql(column!)} AS id FROM ${sql(table!)}`, [
            { id: unrelated },
          ]);
        }
        assert.deepEqual(
          yield* sql`SELECT thread_id, child_thread_id, payload_json FROM orchestration_v2_projection_subagents`,
          [
            {
              thread_id: unrelated,
              child_thread_id: null,
              payload_json: '{"childThreadId":null,"result":"done"}',
            },
          ],
        );
        assert.deepEqual(
          yield* sql`
          SELECT provider_session_id, thread_id FROM orchestration_v2_projection_provider_sessions
        `,
          [{ provider_session_id: "shared", thread_id: unrelated }],
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM orchestration_v2_projection_provider_session_bindings`,
          [{ provider_session_id: "shared", thread_id: unrelated }],
        );
        assert.deepEqual(
          yield* sql`
          SELECT task_id, pending_outcome_thread_id, pending_outcome_message_id FROM scheduled_tasks
        `,
          [
            {
              task_id: unrelated,
              pending_outcome_thread_id: null,
              pending_outcome_message_id: null,
            },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT relay_delivery_id FROM scheduled_task_webhook_relay_deliveries`,
          [{ relay_delivery_id: "surviving-delivery" }],
        );
        assert.deepEqual(
          yield* sql`SELECT name, status, thread_id, turn_id FROM workflow_steps ORDER BY name`,
          [
            { name: "local", status: "completed", thread_id: null, turn_id: null },
            { name: "remote", status: "completed", thread_id: child, turn_id: "remote-turn" },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT subject_kind, subject_key, subject_json FROM workflow_runs`,
          [{ subject_kind: null, subject_key: null, subject_json: null }],
        );
        assert.deepEqual(yield* sql`SELECT key FROM workflow_run_references`, []);
        assert.deepEqual(yield* sql`SELECT thread_id FROM orchestration_v2_projection_runs`, []);
        assert.equal(yield* maintenance.hardDelete(parent), 0);
        const before = yield* freePages;
        yield* maintenance.maintain();
        assert.isAbove(before - (yield* freePages), 1);
        assert.deepEqual(yield* sql`PRAGMA journal_mode`, [{ journal_mode: "wal" }]);
      }).pipe(Effect.provide(maintenanceLayer.pipe(Layer.provideMerge(database))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("delegates a hard-delete and maintenance to the registered native bridge", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const bridge = Layer.succeed(SqliteMaintBridge, {
      hardDelete: (threadId) =>
        Effect.sync(() => {
          calls.push(threadId);
          return 42;
        }),
      maintain: () =>
        Effect.sync(() => {
          calls.push("maintenance");
          return true;
        }),
    });
    yield* Effect.gen(function* () {
      const maintenance = yield* SqliteMaintService;
      assert.equal(yield* maintenance.hardDelete(parent), 42);
      yield* maintenance.maintain();
    }).pipe(Effect.provide(layer.pipe(Layer.provide(Layer.merge(bridge, Sqlite.layerMemory)))));
    assert.deepEqual(calls, [parent, "maintenance"]);
  }),
);

it.effect(
  "uses stream index rather than full application_event_version scan for replay high-water update",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const replayPruneStatement = recipe.beforeBindings.find((statement) =>
        statement.sql.some((line) => line.includes("orchestration_v2_projection_metadata")),
      );
      assert.isDefined(replayPruneStatement);
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${replayPruneStatement.sql.join("\n")}`,
        ["event-log-pruned-through", 1, JSON.stringify(["thread-1"])],
      );
      const details = plan.map((row) => row.detail);
      assert.isFalse(
        details.some((detail) => detail.includes("idx_orchestration_events_application_sequence")),
        `expected stream index, got: ${details.join(" | ")}`,
      );
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_orchestration_events_agent_stream_sequence") ||
            detail.includes("idx_orch_events_stream_sequence"),
        ),
        `expected stream index, got: ${details.join(" | ")}`,
      );
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect.each([
  { engine: "SQLite fallback", native: false },
  ...(process.env.CANICODE_TEST_NATIVE === "1" ? [{ engine: "Rust sidecar", native: true }] : []),
])(
  "$engine skips search scrubbing for delegated threads and scrubs soft-deleted searchable threads",
  ({ native }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const dbPath = path.join(directory, "statev2.sqlite");
      const database = Sqlite.layerFromPath(dbPath);
      let nativeScrubCalls = 0;
      const maintenanceLayer = layer.pipe(
        Layer.provide(
          Layer.effect(
            SqliteMaintBridge,
            Effect.gen(function* () {
              const client = native
                ? yield* CanicodeNativeClient.make()
                : yield* CanicodeNativeClient;
              if (native) {
                const health = yield* client.health();
                assert.isTrue(health.sqliteHardDeleteThread);
                assert.isTrue(health.sqliteScrubSearch);
              }
              return yield* makeNativeSqliteMaintBridge(dbPath, {
                health: client.health,
                sqliteHardDeleteThread: client.sqliteHardDeleteThread,
                sqliteVacuum: client.sqliteVacuum,
                sqliteScrubSearch: (params) => {
                  nativeScrubCalls += 1;
                  return client.sqliteScrubSearch(params);
                },
              });
            }),
          ).pipe(Layer.provide(CanicodeNativeClient.layerDisabled)),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* SqliteMaintService;
        const delegated = ThreadId.make("delegated-task-thread");
        const searchable = ThreadId.make("searchable-user-thread");
        yield* sql`INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES ('project', 'Project', '/repo', '[]', ${now}, ${now})`;
        // Insert a live searchable thread with a message (indexed by the FTS5 insert trigger),
        // then soft-delete it so the exclude trigger leaves a contentless-delete origin record.
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${searchable}, 'project', 'Searchable', 'codex', 'full-access', 'default',
            ${now}, ${now}, NULL, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'searchable-msg', ${searchable}, 'assistant', 0, ${now}, ${now},
            json_object('text', 'soft deleted qzjsecret phrase')
          )
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${now}
          WHERE thread_id = ${searchable}
        `;
        // Insert a delegated task thread (excluded from FTS5) with a finished message.
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${delegated}, 'project', 'Delegated', 'codex', 'full-access', 'default',
            ${now}, ${now}, ${now}, '{"delegatedFrom":{"threadId":"parent-1"}}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'delegated-msg', ${delegated}, 'assistant', 0, ${now}, ${now},
            json_object('text', 'delegated output')
          )
        `;
        const shadowPostings = sql<{ readonly count: number }>`
          SELECT count(*) AS count FROM orchestration_v2_message_search_data
          WHERE instr(block, CAST('qzj' AS BLOB)) > 0
        `.pipe(Effect.map((rows) => rows[0]!.count));
        assert.isAbove(yield* shadowPostings, 0);

        // Hard-deleting the delegated thread must NOT scrub FTS5 even though an unrelated
        // delete-list origin record already exists in orchestration_v2_message_search_data.
        assert.isAbove(yield* maintenance.hardDelete(delegated), 0);
        if (native) assert.equal(nativeScrubCalls, 0);
        assert.isAbove(yield* shadowPostings, 0);

        // Hard-deleting the soft-deleted searchable thread scrubs its shadow postings incrementally.
        assert.isAbove(yield* maintenance.hardDelete(searchable), 0);
        if (native) assert.isAbove(nativeScrubCalls, 0);
        assert.equal(yield* shadowPostings, 0);
      }).pipe(Effect.provide(maintenanceLayer.pipe(Layer.provideMerge(database))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("loops incremental native sqliteScrubSearch until done and skips it when unneeded", () =>
  Effect.gen(function* () {
    const scrubInputs: Array<{ readonly dbPath: string; readonly allowNewRound?: boolean }> = [];
    let remaining = 2;
    const bridge = yield* makeNativeSqliteMaintBridge("/fixture/statev2.sqlite", {
      health: () =>
        Effect.succeed({
          version: "fixture",
          actors: [],
          wgInterfaces: [],
          sqliteHardDeleteThread: true,
          sqliteScrubSearch: true,
        }),
      sqliteHardDeleteThread: ({ threadId }) =>
        Effect.succeed({
          removed: 3,
          invalidOwnership: false,
          searchNeedsScrub: threadId === parent,
        }),
      sqliteScrubSearch: (params) =>
        Effect.sync(() => {
          scrubInputs.push(params);
          const startedRound = scrubInputs.length === 1;
          remaining -= 1;
          return { done: remaining <= 0, startedRound };
        }),
      sqliteVacuum: () => Effect.succeed(null),
    });

    assert.equal(yield* bridge.hardDelete!(ThreadId.make("delegated-skip")), 3);
    assert.deepEqual(scrubInputs, []);

    assert.equal(yield* bridge.hardDelete!(parent), 3);
    assert.deepEqual(scrubInputs, [
      { dbPath: "/fixture/statev2.sqlite", allowNewRound: true },
      { dbPath: "/fixture/statev2.sqlite", allowNewRound: true },
    ]);
  }),
);
