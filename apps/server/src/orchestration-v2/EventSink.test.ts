import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextTransfer,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

const mergeBackFixture = Effect.fn("test.mergeBackFixture")(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const timestamp = DateTime.formatIso(now);
  const sourceId = ThreadId.make("merge-source");
  const targetId = ThreadId.make("merge-target");
  const earlierRunId = RunId.make("merge-source-earlier-run");
  const runId = RunId.make("merge-source-run");
  const transfer: OrchestrationV2ContextTransfer = {
    id: ContextTransferId.make("merge-transfer"),
    type: "merge_back",
    sourceThreadId: sourceId,
    targetThreadId: targetId,
    sourcePoint: { threadId: sourceId, runId },
    basePoint: null,
    sourceProviderInstanceId: null,
    targetProviderInstanceId: null,
    targetRunId: null,
    status: "pending",
    resolution: null,
    createdBy: "user",
    error: null,
    createdAt: now,
    updatedAt: now,
    consumedAt: null,
  };
  yield* sql`INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    created_at, updated_at, payload_json
  ) VALUES (${sourceId}, 'project', 'Source', 'codex', 'full-access', 'default', ${timestamp}, ${timestamp}, '{}'),
    (${targetId}, 'project', 'Target', 'codex', 'full-access', 'default', ${timestamp}, ${timestamp}, '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs (
    run_id, thread_id, ordinal, provider, status, requested_at, payload_json
  ) VALUES (${earlierRunId}, ${sourceId}, 1, 'codex', 'completed', ${timestamp}, '{}'),
    (${runId}, ${sourceId}, 2, 'codex', 'completed', ${timestamp}, '{}')`;
  const planned = {
    commandId: CommandId.make("merge-back"),
    commandType: "thread.merge_back",
    threadId: targetId,
    acceptedAt: now,
    effects: [],
    events: [
      {
        id: EventId.make("merge-created"),
        type: "context-transfer.created" as const,
        threadId: targetId,
        occurredAt: now,
        payload: transfer,
      },
    ],
  };
  return { sink, sql, now, timestamp, sourceId, targetId, earlierRunId, runId, transfer, planned };
});

it.effect.each(["rolled_back", "running", "completed", "waiting"] as const)(
  "rechecks merge-back eligibility when the source run is %s at commit",
  (status) =>
    Effect.gen(function* () {
      const { sink, sql, runId, planned } = yield* mergeBackFixture();
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status} WHERE run_id = ${runId}`;
      const result = yield* sink.commitCommand(planned);
      const eligible = status === "completed" || status === "waiting";
      assert.equal(result.receipt.status, eligible ? "accepted" : "rejected");
      assert.deepEqual(
        yield* sql`SELECT status FROM orchestration_v2_projection_context_transfers`,
        eligible ? [{ status: "pending" }] : [],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("only queues attachments released by settling a deleted source's merge-back", () =>
  Effect.gen(function* () {
    const {
      sink,
      sql,
      now,
      timestamp,
      sourceId,
      targetId,
      earlierRunId,
      runId,
      transfer,
      planned,
    } = yield* mergeBackFixture();
    assert.isTrue((yield* sink.commitCommand(planned)).committed);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${timestamp}
      WHERE thread_id = ${sourceId}`;
    // The target also retains the source's earlier run through its frozen fork membership.
    yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = json_array(${earlierRunId})
      WHERE thread_id = ${targetId}`;
    for (const [run, file] of [
      [earlierRunId, "source_retained"],
      [runId, "source_released"],
    ] as const) {
      yield* sql`INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (${file}, ${sourceId}, ${run}, 'user', 0, ${timestamp}, ${timestamp},
        json_object('attachments', json_array(json_object('id', ${file}))))`;
    }

    const commandId = CommandId.make("consume-deleted-merge-back");
    yield* sink.commitCommand({
      commandId,
      commandType: "message.dispatch",
      acceptedAt: now,
      threadId: targetId,
      effects: [],
      events: [
        {
          id: EventId.make("merge-consumed"),
          type: "context-transfer.updated",
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...transfer,
            status: "consumed",
            resolution: {
              strategy: "fork_delta_context",
              contextHandoffId: ContextHandoffId.make("merge-handoff"),
            },
            consumedAt: now,
          },
        },
      ],
    });
    assert.deepEqual(
      yield* sql`SELECT thread_id, effect_type, json_extract(payload_json, '$.attachmentIds') AS files
        FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}`,
      [{ thread_id: sourceId, effect_type: "attachment.cleanup", files: '["source_released"]' }],
    );
  }).pipe(Effect.provide(layer)),
);
