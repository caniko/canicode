// @effect-diagnostics nodeBuiltinImport:off - disposable Git index and real setup subprocess.
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as NodeChildProcess from "node:child_process";
import { CanicodeNativeClient } from "../native/CanicodeNativeClient.ts";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { delegatedSetup } from "./DelegatedSetup.ts";
import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import { ProviderThreadId, ProviderTurnId } from "@t3tools/contracts";
import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { digest, type Child } from "./CoreLedger.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(PlatformCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);
const admissionLayer = Layer.unwrap(
  Effect.gen(function* () {
    const enabled = yield* Config.String("CANICODE_TEST_NATIVE").pipe(Config.withDefault(""));
    return enabled
      ? layer.pipe(
          Layer.provide(
            CanicodeNativeClient.layer({ disableProcessMonitor: true, peerMesh: false }),
          ),
        )
      : layer;
  }),
);
const child = (key: string): Child => ({
  id: key,
  node: `node:${key}`,
  key,
  scope: { isolation: "shared_workspace", paths: [`src/${key}`] },
  role: "leaf",
  route: "route",
  effort: "medium",
  capability: "v1",
  permissions: "restricted",
  grant: null,
  request: { key },
});
const batch = (...children: Child[]) => ({
  id: "group",
  parent: "parent",
  revision: "rev",
  grouped: true,
  children,
});
const rig = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const core = yield* sink.core;
  const db = core.ledger;
  const time = yield* DateTime.now;
  const threadId = ThreadId.make("parent");
  const runId = RunId.make("run");
  const finish = (
    key: string,
    status: "completed" | "cancelled" | "failed" = "completed",
    result: string = status,
  ) =>
    sink.write({
      events: [
        {
          id: EventId.make(`finish:${key}`),
          type: "subagent.updated",
          threadId,
          occurredAt: time,
          payload: {
            id: NodeId.make(`node:${key}`),
            threadId,
            runId,
            parentNodeId: NodeId.make("root"),
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("acp"),
            providerInstanceId: ProviderInstanceId.make("instance"),
            providerThreadId: null,
            childThreadId: ThreadId.make(key),
            nativeTaskRef: null,
            prompt: key,
            title: null,
            model: null,
            status,
            result,
            startedAt: time,
            completedAt: time,
            updatedAt: time,
          },
        },
      ],
    });
  const capture = (unchanged: boolean) => {
    const id = CheckpointId.make("checkpoint");
    return sink.commitCommand({
      commandId: CommandId.make("command:capture"),
      commandType: "checkpoint.capture",
      acceptedAt: time,
      threadId,
      effects: [],
      ...(unchanged ? { unchangedCheckpointId: id } : {}),
      events: [
        {
          type: "checkpoint.captured",
          threadId,
          runId,
          id: EventId.make("saved"),
          occurredAt: time,
          payload: {
            id,
            threadId,
            scopeId: CheckpointScopeId.make("scope"),
            runId,
            nodeId: NodeId.make("node"),
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 1,
            ref: CheckpointRef.make("revision"),
            status: "ready",
            files: [],
            capturedAt: time,
          },
        },
      ],
    });
  };
  return { sink, sql, core, db, time, threadId, runId, finish, capture };
});

it.live("only isolated coordinators can reserve scoped leaves and read-only reviewers", () =>
  Effect.gen(function* () {
    const { sql, core } = yield* rig;
    const bound = (
      key: string,
      role: Child["role"],
      projectId: string,
      paths: string[],
      runtimeMode?: "approval-required" | "full-access",
    ): Child => {
      const scope: Child["scope"] = {
        isolation: paths.length ? "shared_workspace" : "read_only",
        paths,
      };
      const worker: NonNullable<Child["worker"]> = {
        version: 1,
        threadId: key,
        projectId,
        cwd: `/owned/${projectId}`,
        directoryId: projectId,
        launcher: "/bin/omp-scoped",
        instanceId: "ohmypi",
        model: "astra",
        effort: "medium",
        interactionMode: "default",
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
        scope: { role, mounts: paths.map((path) => ({ path, identity: path })) },
      };
      return { ...child(key), role, scope, worker, permissions: digest({ scope, worker }) };
    };
    const coordinator = bound("a", "coordinator", "janus", ["sorter", "Cargo.toml"], "full-access");
    const sibling = bound("b", "coordinator", "sorrel", ["sorter/src", "Cargo.toml"]);
    yield* core.reserve(batch(coordinator, sibling));
    yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key IN ('launch:a', 'launch:b')`;
    const nested = (...items: Child[]) => ({ ...batch(...items), id: "inside", parent: "a" });
    const overlap = yield* Effect.flip(
      core.reserve(
        nested(
          bound("first", "leaf", "janus", ["sorter"], "full-access"),
          bound("second", "leaf", "janus", ["sorter/src"], "full-access"),
        ),
      ),
    );
    assert.equal(overlap.message, "WRITE_SCOPE_CONFLICT");
    for (const denied of [
      child("unbound"),
      bound("other", "leaf", "sorrel", ["sorter"], "full-access"),
      bound("prefix", "leaf", "janus", ["sorter-other"], "full-access"),
      bound("nested", "coordinator", "janus", ["sorter"], "full-access"),
      bound("writer", "reviewer", "janus", ["sorter"], "full-access"),
    ]) {
      assert.include(String(yield* Effect.flip(core.reserve(nested(denied)))), "DELEGATION_DENIED");
    }
    // A supervised or legacy coordinator cannot widen a nested leaf to full-access.
    assert.include(
      String(
        yield* Effect.flip(
          core.reserve({
            ...batch(bound("escalated", "leaf", "sorrel", ["sorter/src"], "full-access")),
            id: "inside-b",
            parent: "b",
          }),
        ),
      ),
      "DELEGATION_DENIED",
    );
    yield* core.reserve(
      nested(
        bound("impl", "leaf", "janus", ["sorter/src"], "full-access"),
        bound("audit", "reviewer", "janus", [], "approval-required"),
      ),
    );
    yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key='launch:audit'`;
    assert.deepEqual((yield* core.checkDelegatedRuntime("audit"))?.scope, {
      role: "reviewer",
      mounts: [],
    });
    yield* sql`UPDATE core_outbox SET payload_json=json_set(payload_json,'$.worker.scope.role','leaf')
      WHERE action_key='launch:audit'`;
    assert.include(
      String(yield* Effect.flip(core.checkDelegatedRuntime("audit"))),
      "WRITE_SCOPE_UNSUPPORTED",
    );
  }).pipe(Effect.provide(admissionLayer)),
);

it.effect("H3-03 persists semantic state only at a ready workspace boundary", () =>
  Effect.gen(function* () {
    const { sink, sql, core, db, time, threadId, runId, capture } = yield* rig;
    const reason = yield* Config.String("CANICODE_TEST_BOUNDARY").pipe(
      Config.withDefault("CHECKPOINT_REQUIRED"),
    );
    yield* sink.write({
      events: [
        {
          type: "turn-item.updated",
          threadId,
          runId,
          id: EventId.make("boundary"),
          occurredAt: time,
          payload: {
            type: "error",
            threadId,
            runId,
            id: TurnItemId.make("boundary"),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: null,
            startedAt: time,
            completedAt: time,
            updatedAt: time,
            failure: {
              class: "transport_error",
              code: null,
              retryable: false,
              message: `ACP wire: ${reason}`,
            },
          },
        },
      ],
    });
    const attempt = yield* db.start(threadId, 0, "inspect", { path: "src" });
    yield* db.finish(attempt, { adapter: "reader", kind: "verified_no_effect", ref: "receipt" });
    yield* core.verify(threadId, "lint", "revision", "report", 0);
    assert.deepStrictEqual(yield* sql`SELECT state FROM core_checkpoint`, [{ state: "preparing" }]);
    yield* capture(false);
    assert.deepStrictEqual(yield* sql`SELECT current_revision_id FROM core_objective`, [
      { current_revision_id: "revision" },
    ]);
    const rows = yield* sql<{
      body: string;
    }>`SELECT payload_json AS body FROM core_checkpoint c JOIN core_event e ON e.event_id=c.semantic_ref WHERE c.state='committed' AND revision_id='revision'`;
    assert.strictEqual(rows.length, 1);
    const record = JSON.parse(rows[0]!.body);
    assert.equal(record.revision_id, "revision");
    assert.deepStrictEqual(record.semantic.decisions, [reason]);
    assert.deepStrictEqual(record.semantic.completed_check_refs, ["lint"]);
    assert.deepStrictEqual(record.operation_refs, [attempt.key]);
    assert.equal(record.session_generation, 0);
    assert.equal((yield* db.task(threadId))?.session_generation, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "wire receipts keep absent usage distinct from zero and deduplicate by instance and request",
  () =>
    Effect.gen(function* () {
      const { core, sql, threadId } = yield* rig;
      const unknown = {
        inputTokens: null,
        outputTokens: null,
        cachedReadTokens: null,
        cachedWriteTokens: null,
        thoughtTokens: null,
      };
      const requests = [
        { requestId: "a", usage: unknown },
        {
          requestId: "b",
          usage: { ...unknown, inputTokens: 100, outputTokens: 5, cachedReadTokens: 0 },
        },
        {
          requestId: "c",
          usage: { ...unknown, inputTokens: 110, outputTokens: 8, cachedReadTokens: 80 },
        },
      ];
      yield* core.recordUsage(threadId, "route", requests);
      yield* core.recordUsage(threadId, "route", requests);
      assert.deepEqual(
        yield* sql`SELECT provider_request_id,input_tokens,cached_input_tokens,output_tokens,cost_usd_micros,cost_kind FROM core_usage ORDER BY provider_request_id`,
        [
          {
            provider_request_id: "a",
            input_tokens: null,
            cached_input_tokens: null,
            output_tokens: null,
            cost_usd_micros: null,
            cost_kind: "unknown",
          },
          {
            provider_request_id: "b",
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 5,
            cost_usd_micros: null,
            cost_kind: "unknown",
          },
          {
            provider_request_id: "c",
            input_tokens: 110,
            cached_input_tokens: 80,
            output_tokens: 8,
            cost_usd_micros: null,
            cost_kind: "unknown",
          },
        ],
      );
      const conflict = yield* Effect.flip(
        core.recordUsage(threadId, "route", [{ requestId: "c", usage: unknown }]),
      );
      assert.equal(conflict.message, "IDEMPOTENCY_CONFLICT");
      yield* core.recordUsage(threadId, "another", [{ requestId: "c", usage: unknown }]);
      assert.deepEqual(
        yield* sql`SELECT route_instance_id,cached_input_tokens FROM core_usage WHERE provider_request_id='c' ORDER BY route_instance_id`,
        [
          { route_instance_id: "another", cached_input_tokens: null },
          { route_instance_id: "route", cached_input_tokens: 80 },
        ],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("late wire receipts preserve the original objective without renewing a lease", () =>
  Effect.gen(function* () {
    const { core, db, sql, finish } = yield* rig;
    const a = child("a");
    const b = child("b");
    yield* core.reserve(batch(a, b));
    yield* core.launch("parent", a);
    yield* db.replace("b", 0, { ...child("replacement"), scope: b.scope }, "owner-stopped");
    yield* core.expire("2099-01-01T00:00:00.000Z");
    const usage = {
      inputTokens: 100,
      cachedReadTokens: null,
      cachedWriteTokens: null,
      outputTokens: 5,
      thoughtTokens: null,
    };
    for (const id of ["a", "b"]) {
      yield* core.recordUsage(id, "instance", [{ requestId: id, usage }]);
      assert.isUndefined(yield* db.task(id));
    }
    yield* finish("a", "cancelled");
    yield* core.recordUsage("a", "instance", [{ requestId: "a", usage }]);
    assert.deepStrictEqual(
      yield* sql`SELECT task_id,objective_id,input_tokens,cached_input_tokens FROM core_usage ORDER BY task_id`,
      [
        { task_id: "a", objective_id: "parent", input_tokens: 100, cached_input_tokens: null },
        { task_id: "b", objective_id: "parent", input_tokens: 100, cached_input_tokens: null },
      ],
    );
    assert.deepStrictEqual(yield* sql`SELECT objective_id FROM core_objective`, [
      { objective_id: "parent" },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "C3-06 aggregate parent and native child observations stay attributable and unbilled",
  () =>
    Effect.gen(function* () {
      const { core, sink, sql, time, threadId, runId } = yield* rig;
      yield* core.reserve(batch(child("a")));
      const providerThreadId = ProviderThreadId.make("session");
      yield* sink.write({
        events: [
          {
            id: EventId.make("parent-usage"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: time,
            payload: {
              id: ProviderTurnId.make("turn"),
              providerThreadId,
              nodeId: NodeId.make("root"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: time,
              completedAt: time,
              tokenUsage: { usedTokens: 42, outputTokens: 0, updatedAt: DateTime.formatIso(time) },
            },
          },
          {
            id: EventId.make("child-usage"),
            type: "subagent.updated",
            threadId,
            occurredAt: time,
            payload: {
              id: NodeId.make("internal"),
              threadId,
              runId,
              parentNodeId: NodeId.make("root"),
              origin: "provider_native",
              createdBy: "agent",
              driver: ProviderDriverKind.make("acp"),
              providerInstanceId: ProviderInstanceId.make("instance"),
              providerThreadId,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "read",
              title: null,
              model: null,
              status: "completed",
              result: "ok",
              startedAt: time,
              completedAt: time,
              updatedAt: time,
              usage: { tokens: 10 },
            },
          },
        ],
      });
      const rows = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM core_event WHERE event_type='usage.aggregate' ORDER BY aggregate_sequence`;
      assert.deepEqual(
        rows.map((row) => JSON.parse(row.payload_json)),
        [
          {
            task: threadId,
            agent: "root",
            request: "turn",
            session: "session",
            aggregate: true,
            source: "provider-turn.updated",
            usage: { usedTokens: 42, outputTokens: 0, updatedAt: DateTime.formatIso(time) },
          },
          {
            task: threadId,
            agent: "internal",
            request: "internal",
            session: "session",
            aggregate: true,
            source: "subagent.updated",
            usage: { tokens: 10 },
          },
        ],
      );
      assert.deepEqual(yield* sql`SELECT * FROM core_usage`, []);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "C2-01 C2-05 one group delivery for four terminal slots, never an intermediate or late wake",
  () =>
    Effect.gen(function* () {
      const { sql, core, finish } = yield* rig;
      const group = batch(...["a", "b", "c", "d"].map(child));
      yield* core.reserve(group);
      yield* core.reserve(group);
      assert.equal((yield* sql`SELECT task_id FROM core_task WHERE role='leaf'`).length, 4);
      for (const id of ["a", "b", "c"]) {
        assert.deepStrictEqual(yield* core.delivery(`node:${id}`, "completed"), []);
        yield* finish(id);
      }
      assert.deepStrictEqual(yield* core.delivery("node:d", "completed"), [
        "node:a",
        "node:b",
        "node:c",
        "node:d",
      ]);
      yield* finish("d");
      assert.deepStrictEqual(yield* core.delivery("node:d", "completed"), []);
      assert.equal(
        (yield* sql`SELECT * FROM core_group WHERE final_wake_key='wake:group'`).length,
        1,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "C2-02 C2-03 C5-08 preflight and reservation rollback never leave launchable siblings",
  () =>
    Effect.gen(function* () {
      const { sql, core } = yield* rig;
      const a = child("a"),
        b = child("b");
      const conflict = yield* Effect.flip(
        core.reserve(batch(a, { ...b, scope: { ...b.scope, paths: ["src/A/nested/"] } })),
      );
      assert.equal(conflict.message, "WRITE_SCOPE_CONFLICT");
      const invalid = yield* Effect.flip(core.reserve(batch(a, { ...b, effort: "max" })));
      assert.equal(invalid.message, "AUTHORIZATION_REQUIRED");
      assert.deepStrictEqual(yield* sql`SELECT * FROM core_outbox`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM core_work_item`, []);
      const isolated = (key: string, path = "src"): Child => ({
        ...child(key),
        scope: { isolation: "worktree", paths: [path] },
      });
      const unsafe = yield* Effect.flip(core.reserve(batch(isolated("c", "../src"))));
      assert.equal(unsafe.message, "INVALID_WRITE_SCOPE");
      yield* core.reserve(batch(a, b, isolated("c"), isolated("d")));
      assert.equal((yield* sql`SELECT * FROM core_outbox`).length, 4);
    }).pipe(Effect.provide(layer)),
);

it.effect("only definitive launch rejection retires work and unstarted siblings", () =>
  Effect.gen(function* () {
    const { sql, core, db, finish } = yield* rig;
    const rejected = child("a");
    const sibling = child("b");
    const accepted = child("c");
    const group = batch(rejected, sibling, accepted);
    yield* core.reserve(group);
    yield* core.launch("parent", rejected);
    yield* core.launch("parent", accepted);
    yield* db.addGate({
      id: "inspection:b",
      objective: "parent",
      revision: "rev",
      authority: "primary",
      kind: "required_check",
    });
    yield* db.rejectLaunch("parent", "command:a", rejected.id, null);
    assert.deepStrictEqual(yield* sql`SELECT state FROM core_outbox ORDER BY action_key`, [
      { state: "in_flight" },
      { state: "pending" },
      { state: "in_flight" },
    ]);
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status)
      VALUES ('command:c','thread','parent','delegated_task.request','2026-01-01',0,'accepted')`;
    yield* db.rejectLaunch("parent", "command:c", accepted.id, "provider_disabled");
    yield* db.rejectLaunch("parent", "command:a", rejected.id, "provider_disabled");
    yield* db.rejectLaunch("parent", "command:a", rejected.id, "provider_disabled");
    yield* core.reserve(group);
    assert.isTrue(yield* Effect.isFailure(core.launch("parent", sibling)));
    assert.deepStrictEqual(yield* sql`SELECT state FROM core_outbox ORDER BY action_key`, [
      { state: "dead" },
      { state: "dead" },
      { state: "in_flight" },
    ]);
    assert.deepStrictEqual(yield* db.blockers("parent"), {
      gates: [],
      operations: [],
      work: [{ work_item_id: "c" }],
    });
    assert.equal(
      (yield* Effect.flip(core.prepareSettlement("active", "parent"))).message,
      "PENDING_GATE",
    );
    assert.deepStrictEqual(yield* core.delivery(accepted.node, "completed"), [accepted.node]);
    yield* finish(accepted.id);
    yield* core.prepareSettlement("retired", "parent");
  }).pipe(Effect.provide(layer)),
);

it.effect("a durable dispatch rejection frees the reservation without replay", () =>
  Effect.gen(function* () {
    const { sink, db, core, threadId, time } = yield* rig;
    const task = child("rejected");
    yield* core.reserve(batch(task));
    yield* core.launch(threadId, task);
    const commandId = CommandId.make("refused");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId,
      commandType: "delegated_task.request",
      rejectedAt: time,
      error: "refused",
    });
    yield* core.expire("2099-01-01T00:00:00Z");
    yield* db.rejectLaunch(threadId, commandId, task.id, null);
    assert.isTrue(yield* Effect.isFailure(core.launch(threadId, task)));
    yield* core.prepareSettlement("after-rejection", threadId);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "C1-05 C2-04 C6-05 reject changed capabilities and reconcile a partial launch by stable identity",
  () =>
    Effect.gen(function* () {
      const { sql, core } = yield* rig;
      const a = child("a"),
        b = child("b");
      yield* core.reserve(batch(a, b));
      assert.equal((yield* sql`SELECT * FROM core_outbox WHERE state='pending'`).length, 2);
      assert.equal(
        (yield* Effect.flip(core.launch("parent", { ...a, capability: "v2" }))).message,
        "STALE_CAPABILITY",
      );
      yield* core.launch("parent", a);
      yield* core.reserve(batch(a, b));
      assert.equal(
        (yield* Effect.flip(core.launch("parent", a))).message,
        "RECONCILIATION_REQUIRED",
      );
      yield* core.launch("parent", b);
      assert.equal(
        (yield* sql`SELECT * FROM core_outbox WHERE delivery_attempts=1 AND state='in_flight'`)
          .length,
        2,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "acknowledged policy children replay at capacity and release one slot on completion",
  () =>
    Effect.gen(function* () {
      const { sql, core, sink, time, threadId, finish } = yield* rig;
      const leaf = (key: string): Child => ({
        ...child(key),
        admission: {
          pack: "test",
          version: "1",
          snapshot: "v1",
          maxActiveLeaves: 2,
          input: { role: "leaf", effort: "medium" },
          plan: {
            driver: "acp",
            route: "route",
            model: "model",
            inspection: false,
            prediction: { cost: 1 },
          },
        },
      });
      const a = leaf("a");
      const b = leaf("b");
      const next = { ...batch(leaf("c")), id: "next" };
      yield* core.reserve(batch(a, b));
      yield* core.launch(threadId, a);
      const id = ThreadId.make(a.id);
      const instanceId = ProviderInstanceId.make("instance");
      yield* sink.write({
        events: [
          {
            id: EventId.make("created:a"),
            type: "thread.created",
            threadId: id,
            occurredAt: time,
            payload: {
              id,
              createdBy: "agent",
              creationSource: "server",
              projectId: ProjectId.make("project"),
              title: a.key,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "model" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: threadId,
                rootThreadId: threadId,
                relationshipToParent: "subagent",
              },
              forkedFrom: { type: "node", nodeId: NodeId.make(a.node) },
              createdAt: time,
              updatedAt: time,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
        ],
      });
      const accepted = yield* core.accepted(a.id, a.request);
      yield* core.reserve(batch(accepted, b));
      assert.equal(
        (yield* Effect.flip(core.accepted(a.id, { key: "changed" }))).message,
        "IDEMPOTENCY_CONFLICT",
      );
      assert.equal((yield* Effect.flip(core.reserve(next))).message, "ACTIVE_LEAF_LIMIT");
      assert.deepStrictEqual(yield* sql`SELECT * FROM core_group WHERE group_id='next'`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM core_outbox WHERE event_id='next'`, []);
      yield* finish(a.id);
      yield* core.reserve(next);
      assert.deepStrictEqual(yield* sql`SELECT state FROM core_outbox WHERE event_id='next'`, [
        { state: "pending" },
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "C2-06 C2-08 C5-04 replacements fence predecessors, retain retry lineage and preserve terminal failures",
  () =>
    Effect.gen(function* () {
      const { db, core, sql, finish } = yield* rig;
      const a = child("a");
      yield* core.reserve(batch(a, child("b")));
      for (const i of [0, 1]) {
        const attempt = yield* db.start("a", 0, "fetch", { object: "input" });
        assert.equal(attempt.ordinal, i);
        yield* db.finish(attempt, {
          kind: "verified_no_effect",
          adapter: "reader",
          ref: "receipt",
        });
      }
      yield* db.replace("a", 0, { ...child("replacement"), scope: a.scope }, "owner-stopped");
      assert.include(String(yield* Effect.flip(core.checkDelegatedRuntime("a"))), "STALE_OWNER");
      assert.include(
        String(yield* Effect.flip(core.checkDelegatedRuntime("replacement"))),
        "WRITE_SCOPE_UNSUPPORTED",
      );
      assert.equal((yield* Effect.flip(db.start("a", 0, "write", {}))).message, "STALE_OWNER");
      assert.equal(
        (yield* Effect.flip(db.start("replacement", 1, "fetch", { object: "input" }))).message,
        "REPLAY_DENIED",
      );
      yield* finish("a", "failed");
      assert.deepStrictEqual(yield* core.delivery("node:b", "cancelled"), []);
      yield* finish("b", "cancelled");
      assert.deepStrictEqual(yield* core.delivery("node:replacement", "failed"), [
        "node:replacement",
        "node:b",
      ]);
      yield* finish("replacement", "failed");
      const [row] = yield* sql<{
        bundle: string;
      }>`SELECT final_bundle_ref AS bundle FROM core_group`;
      assert.deepStrictEqual(JSON.parse(row!.bundle), [
        {
          child_key: "a",
          state: "failed",
          execution_profile_ref: "node:replacement",
          replaces_task_id: "a",
        },
        {
          child_key: "b",
          state: "cancelled",
          execution_profile_ref: "node:b",
          replaces_task_id: null,
        },
      ]);
      assert.deepStrictEqual(yield* core.delivery("node:a", "completed"), []);
      assert.deepStrictEqual(yield* core.heldSuccessors(["a", "b", "replacement"]), new Set(["a"]));
      yield* db.addGate({
        id: "verification",
        objective: "parent",
        revision: "rev",
        kind: "required_check",
        authority: "runner",
      });
      assert.equal(
        (yield* Effect.flip(core.prepareSettlement("blocked", "parent"))).message,
        "PENDING_GATE",
      );
      yield* db.resolve("runner", "verification", "rev", "green");
      yield* core.prepareSettlement("after-failure", "parent");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "C3-04 C3-05 C5-01 C5-02 C5-03 trusted receipts allow a single same-key retry, never blind replay",
  () =>
    Effect.gen(function* () {
      const { sql, core, db } = yield* rig;
      yield* core.reserve(batch(child("a")));
      const unknown = yield* db.start("a", 0, "mutate", {});
      yield* db.finish(unknown, null);
      assert.equal((yield* Effect.flip(db.start("a", 0, "mutate", {}))).message, "REPLAY_DENIED");
      const first = yield* db.start("a", 0, "submit", {});
      yield* db.finish(first, {
        kind: "provider_idempotency",
        adapter: "transport",
        ref: first.key,
      });
      const second = yield* db.start("a", 0, "submit", {});
      assert.equal(second.key, first.key);
      yield* db.finish(second, { kind: "confirmed_receipt", adapter: "transport", ref: "ack" });
      assert.equal((yield* Effect.flip(db.start("a", 0, "submit", {}))).message, "REPLAY_DENIED");
      assert.equal((yield* sql`SELECT * FROM core_attempt WHERE state='succeeded'`).length, 1);
      assert.equal(
        (yield* sql`SELECT * FROM core_operation WHERE transient_retries_used=1`).length,
        1,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("C5-05 C5-07 gate resolution requires authority and current revision", () =>
  Effect.gen(function* () {
    const { db, core, threadId } = yield* rig;
    yield* db.addGate({
      id: "approval",
      kind: "human_approval",
      authority: "operator",
      objective: threadId,
      revision: "r1",
    });
    assert.deepStrictEqual(yield* db.resolve("worker", "approval", "r1", "self"), []);
    const settle = core.prepareSettlement("blocked", threadId);
    assert.equal((yield* Effect.flip(settle)).message, "PENDING_GATE");
    assert.equal((yield* db.resolve("operator", "approval", "r1", "signed")).length, 1);
    yield* core.prepareSettlement("check", threadId);
    yield* db.advance(threadId, "r2");
    assert.equal(
      (yield* Effect.flip(core.prepareSettlement("stale", threadId))).message,
      "PENDING_GATE",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "C1-03 C5-06 P4-07 scope and revocation checked on every use of a durable effort grant",
  () =>
    Effect.gen(function* () {
      const { db, core, sql } = yield* rig;
      const target = { ...child("a"), grant: "grant", effort: "max" };
      yield* db.issue("operator", {
        id: "grant",
        thread: "parent",
        objective: "parent",
        capability: "v1",
        binding: "restricted",
        expires: "2099-01-01T00:00:00Z",
        authorization: { kind: "effort", level: "max", route: "route", ceiling: "100" },
      });
      yield* db.account("parent", "20");
      for (const mismatch of [{ route: "other" }, { permissions: "other" }])
        assert.equal(
          (yield* Effect.flip(db.authorize("parent", "parent", { ...target, ...mismatch })))
            .message,
          "AUTHORIZATION_REQUIRED",
        );
      yield* core.reserve(batch(target));
      assert.ok(yield* db.authorize("parent", "parent", target));
      assert.equal((yield* db.revoke("agent", "grant")).length, 0);
      assert.ok(yield* db.authorize("parent", "parent", target));
      yield* db.revoke("operator", "grant");
      assert.equal(
        (yield* Effect.flip(core.launch("parent", target))).message,
        "AUTHORIZATION_REQUIRED",
      );
      assert.equal((yield* sql`SELECT * FROM core_grant WHERE revoked_at IS NOT NULL`).length, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("a server without a native transport admits only core-only delegations", () =>
  Effect.gen(function* () {
    const { core, sql } = yield* rig;
    for (const setting of ["CANICODE_CORE_RULES", "CANICODE_CORE_PLUGIN", "CANICODE_POLICY_PACK"]) {
      const error = yield* core
        .reserve({ ...batch(child("a")), id: setting })
        .pipe(
          Effect.provideService(HostProcess.Environment, { [setting]: "configured" }),
          Effect.flip,
        );
      assert.match(String(error), /POLICY_UNAVAILABLE/);
    }
    yield* core.reserve(batch(child("a"))).pipe(Effect.provideService(HostProcess.Environment, {}));
    assert.deepStrictEqual(yield* sql`SELECT action_key FROM core_outbox`, [
      { action_key: "launch:a" },
    ]);
  }).pipe(Effect.provide(layer.pipe(Layer.provide(CanicodeNativeClient.layerDisabled)))),
);

it.live("C6-01 C6-04 pinned audit order and stable action keys survive event redelivery", () =>
  Effect.gen(function* () {
    const { db, core, sql, time, runId, finish } = yield* rig;
    yield* core.reserve(batch(child("a")));
    const threadId = ThreadId.make("a");
    yield* core.observe([
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("done"),
          threadId,
          type: "run.updated",
          occurredAt: time,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("instance"),
            modelSelection: { instanceId: ProviderInstanceId.make("instance"), model: "route" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: time,
            startedAt: time,
            completedAt: time,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      },
    ]);
    yield* core.verify("a", "check", "rev", "report", 0);
    yield* core.verify("a", "check", "rev", "report", 0);
    const event = "on_verification_result:check";
    yield* db.intent(event, "follow-up", "review", { revision: "rev" });
    yield* db.intent(event, "follow-up", "review", { revision: "rev" });
    assert.equal((yield* sql`SELECT * FROM core_outbox WHERE action_key='follow-up'`).length, 1);
    yield* finish("a");
    yield* core.prepareSettlement("settle", "parent");
    if (yield* Config.String("CANICODE_TEST_NATIVE").pipe(Config.withDefault(""))) {
      assert.equal(
        (yield* sql`SELECT * FROM core_hook_audit WHERE implementation_kind='declarative'`).length,
        4,
      );
    }
    assert.deepStrictEqual(
      yield* sql`SELECT hook_name,decision_kind FROM core_hook_audit JOIN core_event USING(event_id) WHERE core_hook_audit.policy_version='1.1' AND length(request_sha256)=64 ORDER BY aggregate_sequence`,
      [
        { hook_name: "before_delegate_task", decision_kind: "allow" },
        { hook_name: "on_turn_completed", decision_kind: "ack" },
        { hook_name: "on_verification_result", decision_kind: "follow_up" },
        { hook_name: "before_thread_settle", decision_kind: "allow" },
      ],
    );
  }).pipe(Effect.provide(admissionLayer)),
);

it.effect(
  "C4-03 only matching abandonment retires a skipped setup gate, including legacy rows",
  () =>
    Effect.gen(function* () {
      const { core, db, sql, finish } = yield* rig;
      const binding = "a".repeat(64);
      const a = child("a");
      const b = child("b");
      yield* core.reserve(batch(a, b));
      for (const task of [a, b]) {
        yield* core.launch("parent", task);
        yield* core.recordSetup(task.id, binding, null, "skipped_unapproved");
      }
      yield* sql`UPDATE core_gate SET revision_id='parent'`;
      yield* finish("a", "cancelled");
      yield* finish("b");
      assert.deepStrictEqual((yield* db.blockers("parent")).gates, [{ gate_id: "setup:b" }]);
      const settle = (id: string, revision: string, closure: string) =>
        core.prepareSettlement(id, "parent").pipe(
          Effect.provideService(HostProcess.Environment, {
            CANICODE_SETUP_DISPOSITIONS: JSON.stringify([
              {
                objective: "parent",
                revision,
                thread: "b",
                binding: closure,
                issuer: "operator",
                expires: "2099-01-01T00:00:00Z",
              },
            ]),
          }),
        );
      assert.equal(
        (yield* Effect.flip(settle("wrong", "rev", "different"))).message,
        "PENDING_GATE",
      );
      yield* settle("ok", "rev", binding);
      yield* db.advance("parent", "next");
      assert.equal((yield* Effect.flip(settle("stale", "rev", binding))).message, "PENDING_GATE");
      yield* settle("renewed", "next", binding);
      assert.deepStrictEqual(yield* sql`SELECT DISTINCT resolved_by FROM core_gate`, [
        { resolved_by: "setup-approver" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT DISTINCT status FROM core_setup_run`, [
        { status: "skipped_unapproved" },
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("only scoped host evidence retires a lost setup attempt without replay", () =>
  Effect.gen(function* () {
    const { core, db, sql, finish } = yield* rig;
    const binding = "a".repeat(64);
    const a = child("a");
    const b = child("b");
    yield* core.reserve(batch(a, b));
    const loseSetup = (task: Child, skipped: boolean) =>
      Effect.gen(function* () {
        yield* core.launch("parent", task);
        if (skipped) yield* core.recordSetup(task.id, binding, null, "skipped_unapproved");
        const grant = `grant:${task.id}`;
        yield* db.issue("operator", {
          id: grant,
          objective: "parent",
          thread: task.id,
          capability: task.permissions,
          binding,
          expires: "2099-01-01T00:00:00Z",
          authorization: { kind: "setup" },
        });
        const attempt = yield* core.recordSetup(task.id, binding, grant, "running");
        yield* core.finishSetup(task.id, binding, attempt, null, "terminal:lost");
        return { grant, attempt };
      });
    const first = yield* loseSetup(b, false);
    const second = yield* loseSetup(a, true);
    yield* db.addGate({
      id: "unrelated",
      objective: "parent",
      revision: "rev",
      kind: "human_approval",
      authority: "setup-approver",
    });
    const entry = {
      objective: "parent",
      revision: "rev",
      thread: a.id,
      binding,
      issuer: "operator",
      expires: "2099-01-01T00:00:00Z",
      uncertain: {
        kind: "verified_no_effect",
        operation: second.attempt.key,
        attempt: `${second.attempt.key}:${second.attempt.ordinal}`,
        evidence: "inspection:cleanup-a",
      },
    };
    const config = (disposition: Record<string, unknown>) => ({
      CANICODE_SETUP_DISPOSITIONS: JSON.stringify([{ ...entry, ...disposition }]),
    });
    const settle = (id: string, disposition: Record<string, unknown>) =>
      core
        .prepareSettlement(id, "parent")
        .pipe(Effect.provideService(HostProcess.Environment, config(disposition)), Effect.flip);
    assert.equal((yield* settle("while-running", {})).message, "PENDING_GATE");
    assert.lengthOf((yield* db.blockers("parent")).operations, 2);

    yield* finish(b.id, "cancelled").pipe(Effect.provideService(HostProcess.Environment, {}));
    yield* finish(a.id, "failed").pipe(Effect.provideService(HostProcess.Environment, config({})));
    assert.deepStrictEqual((yield* db.blockers("parent")).operations, [
      { logical_operation_id: first.attempt.key },
    ]);
    assert.deepStrictEqual((yield* db.blockers("parent")).gates, [{ gate_id: "unrelated" }]);
    assert.equal(
      (yield* Effect.flip(core.recordSetup(a.id, binding, second.grant, "running"))).message,
      "REPLAY_DENIED",
    );

    const forB = {
      thread: b.id,
      uncertain: {
        ...entry.uncertain,
        operation: first.attempt.key,
        attempt: `${first.attempt.key}:${first.attempt.ordinal}`,
        evidence: "inspection:cleanup-b",
      },
    };
    for (const bad of [
      { ...forB, revision: "stale" },
      { ...forB, binding: "wrong-closure" },
      { ...forB, expires: "1970-01-01T00:00:00Z" },
      { ...forB, uncertain: undefined },
      { ...forB, uncertain: { ...forB.uncertain, attempt: `${first.attempt.key}:1` } },
      { ...forB, uncertain: { ...forB.uncertain, operation: second.attempt.key } },
      { ...forB, uncertain: { ...forB.uncertain, evidence: " " } },
    ]) {
      assert.equal((yield* settle("rejected-proof", bad)).message, "PENDING_GATE");
      assert.deepStrictEqual((yield* db.blockers("parent")).operations, [
        { logical_operation_id: first.attempt.key },
      ]);
    }
    assert.equal((yield* settle("operator-cleanup", forB)).message, "PENDING_GATE");
    assert.deepStrictEqual((yield* db.blockers("parent")).operations, []);
    assert.deepStrictEqual((yield* db.blockers("parent")).gates, [{ gate_id: "unrelated" }]);
    assert.equal(
      (yield* Effect.flip(core.recordSetup(b.id, binding, first.grant, "running"))).message,
      "REPLAY_DENIED",
    );
    assert.deepStrictEqual(yield* sql`SELECT DISTINCT status FROM core_setup_run`, [
      { status: "cancelled" },
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT json_extract(payload_json,'$.evidence') AS evidence
        FROM core_event WHERE event_type='setup.disposed' ORDER BY aggregate_sequence`,
      [{ evidence: entry.uncertain.evidence }, { evidence: forB.uncertain.evidence }],
    );
    yield* db.resolve("setup-approver", "unrelated", "rev", "independent-proof");
    yield* core.prepareSettlement("ready", "parent");
  }).pipe(Effect.provide(layer)),
);

it.live(
  "C4-01 C4-02 C4-03 C4-04 C4-05 C4-06 approved setup is scoped, rechecked, and not blindly repeated",
  () =>
    Effect.gen(function* () {
      const { core, sql } = yield* rig;
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "setup-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const git = (...argv: string[]) =>
        NodeChildProcess.execFileSync("git", ["-C", dir, ...argv], { encoding: "utf8" }).trim();
      const command = "sh setup.sh";
      yield* core.reserve(
        batch(...["none", "allowed", "denied", "changed", "failed", "lost"].map(child)),
      );
      const absent = yield* delegatedSetup(
        core,
        "none",
        dir,
        dir,
        undefined,
        undefined,
        Effect.succeed(true),
      );
      assert.equal(absent?.status, "not_configured");
      git("init", "-q");
      NodeFS.writeFileSync(
        NodePath.join(dir, "t3.json"),
        JSON.stringify({ scripts: [{ name: "Prepare", command, runOnWorktreeCreate: true }] }),
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "setup.sh"),
        "printf 'prepared\\n'\nexit \"${SETUP_EXIT:-0}\"\n",
      );
      git("add", "t3.json", "setup.sh");
      const config = JSON.stringify([
        {
          projectRoot: dir,
          tree: git("write-tree"),
          command,
          issuer: "operator",
          expires: "2099-01-01T00:00:00Z",
          allowAuto: true,
        },
      ]);
      const ask = (id: string, allowed = true) =>
        delegatedSetup(core, id, dir, dir, command, config, Effect.succeed(allowed));
      assert.equal((yield* ask("denied", false))?.status, "skipped_unapproved");
      assert.equal((yield* ask("allowed", false))?.status, "skipped_unapproved");
      const allowed = yield* ask("allowed");
      assert(allowed?.status === "running");
      assert(yield* allowed.recheck);
      assert.deepStrictEqual(
        yield* sql`SELECT status FROM core_gate WHERE gate_id='setup:allowed'`,
        [{ status: "pending" }],
      );
      const output = NodeChildProcess.execFileSync("sh", ["-c", allowed.command], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(output, "prepared\n");
      yield* allowed.onOutput(output);
      yield* allowed.finish(0, output);
      assert.deepStrictEqual(
        yield* sql`SELECT status,resolved_by FROM core_gate WHERE gate_id='setup:allowed'`,
        [{ status: "satisfied", resolved_by: "setup-approver" }],
      );
      const failed = yield* ask("failed");
      assert(failed?.status === "running");
      const result = NodeChildProcess.spawnSync("sh", ["-c", failed.command], {
        cwd: dir,
        env: { PATH: yield* Config.String("PATH"), SETUP_EXIT: "7" },
        encoding: "utf8",
      });
      assert.equal(result.status, 7);
      yield* failed.onOutput(result.stdout);
      yield* failed.finish(result.status, "terminal:failed");
      const logs = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM core_event WHERE event_type='setup.output'`;
      assert.deepEqual(
        logs.map((row) => JSON.parse(row.payload_json).chunk),
        [output, result.stdout],
      );
      const lost = yield* ask("lost");
      assert(lost?.status === "running");
      yield* lost.finish(null, "terminal:unknown");
      assert.equal((yield* Effect.flip(ask("lost"))).message, "REPLAY_DENIED");
      NodeFS.writeFileSync(NodePath.join(dir, "setup.sh"), "exit 2\n");
      assert.equal(yield* allowed.recheck, false);
      assert.equal((yield* ask("changed"))?.status, "skipped_unapproved");
      assert.deepStrictEqual(yield* sql`SELECT status FROM core_setup_run ORDER BY status`, [
        { status: "failed" },
        { status: "skipped_unapproved" },
        { status: "skipped_unapproved" },
        { status: "succeeded" },
        { status: "uncertain" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("C1-07 C3-02 caller and runtime ceilings intersect before dispatch", () =>
  Effect.gen(function* () {
    const target = {
      modelSelection: { instanceId: ProviderInstanceId.make("worker"), model: "route" },
      supportedRuntimeModes: ["approval-required"] as const,
    };
    assert.equal(
      (yield* Effect.flip(resolveRuntimeMode("auto", "full-access", target))).code,
      "runtime_mode_escalation_denied",
    );
    assert.equal(yield* resolveRuntimeMode("auto", "inherit", target), "approval-required");
    assert.equal(
      (yield* Effect.flip(resolveRuntimeMode("auto", "auto", target))).code,
      "invalid_request",
    );
  }),
);

it.effect("C2-07 expired groups fence stale owners and publish a blocked bundle", () =>
  Effect.gen(function* () {
    const { core, sql, db, finish } = yield* rig;
    const a = child("a");
    const b = child("b");
    const unsent = child("unsent");
    yield* core.reserve(batch(a, b, unsent));
    yield* core.launch("parent", a);
    yield* core.launch("parent", b);
    assert.equal((yield* core.expire("2099-01-01T00:00:00.000Z")).length, 1);
    assert.equal(yield* db.task("a"), undefined);
    assert.deepStrictEqual(yield* sql`SELECT state FROM core_outbox ORDER BY action_key`, [
      { state: "uncertain" },
      { state: "uncertain" },
      { state: "dead" },
    ]);
    assert.isTrue(yield* Effect.isFailure(core.launch("parent", unsent)));
    assert.include(String(yield* Effect.flip(core.checkDelegatedRuntime("a"))), "STALE_OWNER");
    assert.deepStrictEqual(yield* core.delivery(a.node, "completed"), []);
    yield* finish("a");
    assert.equal(yield* db.task("a"), undefined);
    assert.isTrue((yield* core.heldSuccessors(["a"])).has("a"));
    assert.deepStrictEqual((yield* db.blockers("parent")).work, [{ work_item_id: "b" }]);
    assert.equal(
      (yield* Effect.flip(core.prepareSettlement("waiting", "parent"))).message,
      "PENDING_GATE",
    );
    yield* db.addGate({
      id: "human",
      objective: "parent",
      revision: "rev",
      authority: "operator",
      kind: "human_approval",
    });
    yield* finish("b", "cancelled");
    assert.deepStrictEqual((yield* db.blockers("parent")).work, []);
    assert.equal(
      (yield* Effect.flip(core.prepareSettlement("human", "parent"))).message,
      "PENDING_GATE",
    );
    yield* db.resolve("operator", "human", "rev", "approved");
    yield* core.prepareSettlement("done", "parent");
    assert.deepStrictEqual(
      yield* sql`SELECT state FROM core_group WHERE final_bundle_ref IS NOT NULL`,
      [{ state: "blocked" }],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "settlement reconciles a previously recorded stop only for the expired task's own node",
  () =>
    Effect.gen(function* () {
      const { core, sql, finish, db } = yield* rig;
      const a = child("a");
      yield* core.reserve(batch(a));
      yield* core.launch("parent", a);
      yield* core.expire("2099-01-01T00:00:00.000Z");
      yield* finish("other", "cancelled");
      yield* sql`UPDATE orchestration_v2_projection_subagents SET child_thread_id='a'`;
      assert.isTrue(yield* Effect.isFailure(core.prepareSettlement("wrong-node", "parent")));
      yield* sql`UPDATE orchestration_v2_projection_subagents SET subagent_id='node:a'`;
      yield* core.prepareSettlement("matched", "parent");
      assert.isUndefined(yield* db.task("a"));
      assert.deepStrictEqual(yield* sql`SELECT state FROM core_outbox`, [{ state: "dead" }]);
    }).pipe(Effect.provide(layer)),
);

const deployment = HostProcess.Environment.defaultValue().CANICODE_TEST_POLICY;
const policyTest = it.live.skipIf(!deployment);
const policyLayer = layer.pipe(
  Layer.provide(CanicodeNativeClient.layer({ disableProcessMonitor: true, peerMesh: false })),
);
const environment = { ...HostProcess.Environment.defaultValue(), CANICODE_POLICY_PACK: deployment };
const policyRig = Effect.gen(function* () {
  const ctx = yield* rig;
  yield* ctx.sql.withTransaction(ctx.db.root("parent", "rev", "primary"));
  const planned = Effect.fn("test.plan")(function* (
    id: string,
    reviewer = false,
    fs?: FileSystem.FileSystem,
    effort = reviewer ? "high" : "medium",
  ) {
    const role = reviewer ? "reviewer" : "leaf";
    const plan = yield* ctx.core.policy.plan(
      id,
      undefined,
      role,
      effort,
      false,
      reviewer,
      "parent",
      fs,
    );
    assert.ok(plan);
    const result: Child = {
      ...child(id),
      role,
      effort,
      admission: plan.admission,
      route: plan.admission.plan.route,
      ...(reviewer ? { scope: { isolation: "read_only" as const, paths: [] } } : {}),
    };
    return result;
  });
  return { ...ctx, planned, pack: ctx.core.policy };
});

policyTest(
  "P1-03 P1-04 P1-06 P1-07 P1-08 fence and replace one owner without resetting a retry or counting a prediction as spend",
  () =>
    Effect.gen(function* () {
      const { core, db, sql, planned, pack, finish } = yield* policyRig;
      const meter = { input: 100, cached: 0, output: 10, writes_30m: 0, writes_12h: 0 };
      yield* db.event("parent", "forecast:a", "policy.forecast", {
        work_kind: "mechanical_edit",
        brief: "rename",
        checks: ["build"],
        owned_scope: true,
        inspection_reserved: true,
        basis: "offline",
        cohort: "rename",
        rate_card: "test-card",
        sample_size: 8,
        confidence_bps: 8000,
        failure_bps: 1000,
        execution: meter,
        continuation: meter,
        cold_input: 100,
        briefing: 10,
        inspection: 20,
        verification: 10,
        recovery: 100,
        overhead: 5,
        remaining: 5000,
      });
      const first = yield* planned("a");
      const next = { ...(yield* planned("b")), scope: first.scope };
      assert.equal(first.route, "budget");
      assert.equal(next.route, "primary");
      const extra = yield* Effect.forEach(["c", "d", "e", "f"], (id) => planned(id));
      assert.equal(
        (yield* Effect.flip(core.reserve(batch(first, ...extra)))).message,
        "ACTIVE_LEAF_LIMIT",
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM core_outbox WHERE action_kind='delegate'`,
        [],
      );
      yield* core.reserve(batch(first));
      const attempt = yield* db.start("a", 0, "build", {});
      yield* db.finish(attempt, { kind: "verified_no_effect", adapter: "runner", ref: "receipt" });
      const failure = {
        kind: "infra_transient",
        operation: "build",
        request: {},
        baseline: "before",
        candidate: "after",
        diff: "diff",
        log: "log",
        stopped: "cancelled:receipt",
      };
      const retry = yield* pack.recover("a", 0, failure);
      assert.isNotString(retry);
      if (typeof retry === "string") return assert.fail("transient failure replaced owner");
      assert.equal(retry.ordinal, 1);
      yield* db.finish(retry, { kind: "verified_no_effect", adapter: "runner", ref: "receipt-2" });
      assert.isTrue(yield* Effect.isFailure(pack.recover("a", 0, failure)));
      yield* core.verify("a", "preexisting", "baseline", "red", 1, "contract");
      yield* core.verify("a", "after", "rev", "failed", 1, "contract");
      yield* finish("a", "failed");
      assert.deepStrictEqual(yield* sql`SELECT final_wake_key FROM core_group`, [
        { final_wake_key: null },
      ]);
      const regression = { ...failure, kind: "new_verification_failure" };
      assert.isTrue(
        yield* Effect.isFailure(
          pack.recover("a", 0, { ...regression, baseline: "preexisting" }, next),
        ),
      );
      yield* core.verify("a", "before", "base", "green", 0, "contract");
      assert.isTrue(
        yield* Effect.isFailure(pack.recover("a", 0, { ...regression, stopped: "" }, next)),
      );
      for (let i = 0; i < 2; i++) assert.equal(yield* pack.recover("a", 0, regression, next), "b");
      assert.isUndefined(yield* db.task("a"));
      assert.equal((yield* db.task("b"))?.work_item_id, "a");
      assert.isTrue(yield* Effect.isFailure(db.start("b", 1, "build", {})));
      assert.deepStrictEqual(
        yield* sql`SELECT replaces_task_id,lease_epoch FROM core_task WHERE task_id='b'`,
        [{ replaces_task_id: "a", lease_epoch: 1 }],
      );
      assert.equal(
        (yield* sql`SELECT * FROM policy_escalation JOIN core_outbox USING(action_key)`).length,
        1,
      );
      yield* finish("b");
      assert.equal(
        (yield* sql`SELECT 1 FROM core_event WHERE event_id='prediction:a' AND json_extract(payload_json,'$.plan.prediction.rate_card')='test-card'`)
          .length,
        1,
      );
      assert.equal(
        (yield* sql`SELECT 1 FROM policy_outcome WHERE cost_kind='unknown' AND total_cost_usd_micros IS NULL`)
          .length,
        2,
      );
      assert.isTrue(yield* Effect.isFailure(core.prepareSettlement("blocked", "parent")));
      assert.isTrue(yield* Effect.isFailure(pack.inspect("a", "a", "rev", "diff", "contracts")));
      yield* pack.inspect("a", "parent", "rev", "diff", "contracts");
      assert.equal((yield* db.blockers("parent")).gates.length, 0);
    }).pipe(
      Effect.provide(policyLayer),
      Effect.provideService(HostProcess.Environment, environment),
    ),
);

policyTest(
  "P2-02 P2-03 P2-06 P2-07 P2-08 a fix consumes no second review and cannot erase a failing check or human gate",
  () =>
    Effect.gen(function* () {
      const { db, sql, core, planned, finish } = yield* policyRig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* fs.makeTempFileScoped();
      const host = { ...environment, CANICODE_REVIEW_ASSESSMENTS_FILE: path };
      const assess = (id: string) =>
        planned(id, true, fs).pipe(Effect.provideService(HostProcess.Environment, host));
      const settle = (id: string) =>
        core
          .prepareSettlement(id, "parent")
          .pipe(Effect.provideService(HostProcess.Environment, host));
      const scope = {
        revision: "rev",
        evidence: "diff:base..rev",
        behavior: ["persistence"],
        rationale: "durable write",
        checks: ["contract"],
        base: "base",
        requirements: ["at most once"],
        interfaces: ["store"],
      };
      for (const entries of [
        [{ objective: "other", scope }],
        [{ objective: "parent", scope: { ...scope, revision: "old" } }],
        [
          { objective: "parent", scope },
          { objective: "parent", scope },
        ],
      ]) {
        yield* fs.writeFileString(path, JSON.stringify(entries));
        assert.isTrue(yield* Effect.isFailure(assess("reviewer")));
      }
      yield* fs.writeFileString(
        path,
        JSON.stringify([{ objective: "parent", scope: { ...scope, behavior: ["cosmetic"] } }]),
      );
      assert.isTrue(yield* Effect.isFailure(core.reserve(batch(yield* assess("cosmetic")))));
      assert.deepStrictEqual((yield* db.blockers("parent")).gates, []);
      yield* fs.writeFileString(path, JSON.stringify([{ objective: "parent", scope }]));
      const reviewer = yield* planned("reviewer", true, fs, "xhigh").pipe(
        Effect.provideService(HostProcess.Environment, host),
      );
      assert.ok(reviewer.admission);
      const mismatch = core.policy.record(
        "parent",
        { ...reviewer, effort: "high" },
        reviewer.admission,
      );
      assert.equal((yield* Effect.flip(sql.withTransaction(mismatch))).message, "INVALID_REVIEWER");
      const request = batch(reviewer);
      yield* db.advance("parent", "moved");
      assert.isTrue(yield* Effect.isFailure(core.reserve(request)));
      yield* db.advance("parent", "rev");
      yield* core.reserve(request);
      yield* core.reserve(request);
      yield* core.launch("parent", reviewer);
      assert.deepStrictEqual((yield* db.blockers("parent")).gates, [{ gate_id: "review:parent" }]);
      assert.deepStrictEqual(
        yield* sql`SELECT json_extract(payload_json,'$.evidence') AS evidence FROM core_event WHERE event_id='risk:parent'`,
        [{ evidence: scope.evidence }],
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM core_check_result`, []);
      yield* finish(
        "reviewer",
        "completed",
        JSON.stringify({
          cycle: "review:parent",
          revision: "rev",
          complete: true,
          limits: "static only",
          findings: [
            {
              revision: "rev",
              location: "store:12",
              requirement: "at most once",
              consequence: "duplicate",
              proof: "static_counterexample",
              evidence: "trace",
            },
          ],
        }),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT json_array_length(payload_json,'$.result.blocking') AS blocking
        FROM core_event WHERE event_id='review:parent:report'`,
        [{ blocking: 1 }],
      );
      assert.equal((yield* Effect.flip(settle("blocked"))).message, "PENDING_GATE");
      const contract = { check: "contract", exitCode: 0, evidence: "ci:contract" };
      const defect = { check: "defect", exitCode: 0, evidence: "ci:defect" };
      const submit = (
        revision: string,
        verification: (typeof contract)[],
        reviewer = "reviewer",
        defects = ["defect"],
      ) =>
        fs.writeFileString(
          path,
          JSON.stringify([
            {
              objective: "parent",
              scope,
              verification: [contract],
              postFix: { revision, reviewer, defects, verification },
            },
          ]),
        );
      const deltas = sql`SELECT json_extract(payload_json,'$.revision') AS revision,
        json_array_length(payload_json,'$.delta.failed') AS failed
        FROM core_event WHERE event_type='policy.regression' ORDER BY aggregate_sequence`;
      yield* db.advance("parent", "fix");
      yield* submit("old", [contract, defect]);
      assert.equal((yield* Effect.flip(settle("stale"))).message, "PENDING_GATE");
      yield* submit("fix", [contract, defect], "other");
      assert.equal((yield* Effect.flip(settle("wrong-reviewer"))).message, "MISSING_REVIEW");
      yield* submit("fix", [contract], "reviewer", []);
      assert.equal((yield* Effect.flip(settle("no-defects"))).message, "MISSING_REVIEW");
      yield* submit("fix", [contract, defect], "reviewer", ["defect", "extra"]);
      assert.equal((yield* Effect.flip(settle("wrong-count"))).message, "MISSING_REVIEW");
      assert.deepStrictEqual(yield* sql`SELECT * FROM core_check_result`, []);
      yield* submit("fix", [defect]);
      assert.equal((yield* Effect.flip(settle("removed"))).message, "PENDING_GATE");
      assert.equal((yield* Effect.flip(settle("replay"))).message, "PENDING_GATE");
      yield* submit("fix", [contract], "reviewer", ["contract"]);
      assert.equal((yield* Effect.flip(settle("substitution"))).message, "IDEMPOTENCY_CONFLICT");
      assert.deepStrictEqual(yield* deltas, [{ revision: "fix", failed: 1 }]);
      yield* db.advance("parent", "bad");
      yield* submit("bad", [{ ...contract, exitCode: 1 }]);
      assert.equal((yield* Effect.flip(settle("regressed"))).message, "PENDING_GATE");
      assert.deepStrictEqual(yield* deltas, [
        { revision: "fix", failed: 1 },
        { revision: "bad", failed: 2 },
      ]);
      yield* submit("bad", [contract, defect]);
      assert.equal((yield* Effect.flip(settle("conflict"))).message, "PENDING_GATE");
      yield* db.advance("parent", "green");
      yield* db.addGate({
        id: "human",
        objective: "parent",
        revision: "green",
        authority: "operator",
        kind: "human_approval",
      });
      yield* submit("green", [contract]);
      assert.equal((yield* Effect.flip(settle("missing-defect"))).message, "PENDING_GATE");
      yield* submit("green", [contract, defect]);
      assert.equal((yield* Effect.flip(settle("needs-human"))).message, "PENDING_GATE");
      assert.deepStrictEqual(yield* deltas, [
        { revision: "fix", failed: 1 },
        { revision: "bad", failed: 2 },
        { revision: "bad", failed: 1 },
        { revision: "green", failed: 1 },
        { revision: "green", failed: 0 },
      ]);
      assert.isTrue(
        yield* Effect.isFailure(
          core.reserve({
            ...batch(yield* planned("second", true)),
            id: "second",
            revision: "green",
          }),
        ),
      );
      assert.deepStrictEqual(yield* sql`SELECT automatic_passes_consumed FROM core_review_cycle`, [
        { automatic_passes_consumed: 1 },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT gate_id FROM core_gate WHERE status='pending'`, [
        { gate_id: "human" },
      ]);
      yield* db.resolve("operator", "human", "green", "operator:approval");
      yield* settle("verified");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(policyLayer, NodeServices.layer)),
      Effect.provideService(HostProcess.Environment, environment),
    ),
);

const cleanReport = {
  cycle: "review:parent",
  revision: "rev",
  complete: true,
  limits: "static only",
  findings: [],
};
for (const [name, report] of [
  ["wrong cycle", { ...cleanReport, cycle: "review:other" }],
  ["wrong revision", { ...cleanReport, revision: "old" }],
  ["incomplete", { ...cleanReport, complete: false }],
  ["expired completion", cleanReport],
  ["expired stop", cleanReport],
  ["changed during review", cleanReport],
  ["self-attested checks", { ...cleanReport, verification: [{ check: "contract", exitCode: 0 }] }],
  ["already verified", cleanReport],
  ["failed check", cleanReport],
  ["clean", cleanReport],
] as const) {
  policyTest(`P2-07 reviewer terminal report: ${name}`, () =>
    Effect.gen(function* () {
      const { core, db, sql, finish, planned, capture } = yield* policyRig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* fs.makeTempFileScoped();
      const host = { ...environment, CANICODE_REVIEW_ASSESSMENTS_FILE: path };
      const entry = {
        objective: "parent",
        scope: {
          revision: "rev",
          base: "base",
          behavior: ["persistence"],
          rationale: "durable write",
          checks: ["contract"],
          requirements: ["at most once"],
          interfaces: ["store"],
          evidence: "diff",
        },
      };
      yield* fs.writeFileString(path, JSON.stringify([entry]));
      const reviewer = yield* planned("reviewer", true, fs).pipe(
        Effect.provideService(HostProcess.Environment, host),
      );
      if (name === "clean") {
        const refused = { ...reviewer, id: "refused", key: "refused", node: "node:refused" };
        yield* core.reserve({ ...batch(refused), id: "refused-group" });
        yield* core.launch("parent", refused);
        yield* db.rejectLaunch("parent", "refused-command", refused.id, "runtime_mode_refused");
        assert.deepStrictEqual((yield* db.blockers("parent")).gates, [
          { gate_id: "review:parent" },
        ]);
      }
      yield* core.reserve(batch(reviewer));
      yield* core.launch("parent", reviewer);
      if (name === "clean") yield* capture(true);
      if (name === "already verified" || name === "failed check")
        yield* core.verify(
          "parent",
          "initial",
          "rev",
          "ci:initial",
          name === "failed check" ? 1 : 0,
          "contract",
        );
      const expired = name === "expired completion" || name === "expired stop";
      if (expired) yield* core.expire("2099-01-01T00:00:00.000Z");
      if (name === "changed during review") yield* capture(false);
      const settle = (id: string) =>
        core
          .prepareSettlement(id, "parent")
          .pipe(Effect.provideService(HostProcess.Environment, host));
      const reconcile = (reviewer: string, completed: typeof cleanReport) => {
        const reconciliation = {
          reviewer,
          issuer: "operator",
          evidence: "manual:1",
          report: completed,
        };
        return fs.writeFileString(path, JSON.stringify([{ ...entry, reconciliation }]));
      };
      if (expired) {
        yield* reconcile("reviewer", cleanReport);
        assert.equal((yield* Effect.flip(settle("still-running"))).message, "PENDING_GATE");
        assert.deepStrictEqual(yield* sql`SELECT state FROM core_review_cycle`, [
          { state: "reserved" },
        ]);
        yield* fs.writeFileString(path, JSON.stringify([entry]));
      }
      yield* finish(
        "reviewer",
        name === "expired stop" ? "cancelled" : "completed",
        JSON.stringify(report),
      );
      const submitTransition = (revision: string, exitCode: number, includeBaseline = false) =>
        fs.writeFileString(
          path,
          JSON.stringify([
            {
              ...entry,
              verification: includeBaseline
                ? [{ check: "contract", exitCode: 0, evidence: "ci:baseline" }]
                : [],
              postFix: {
                reviewer: "reviewer",
                revision,
                defects: [],
                verification: [{ check: "contract", exitCode, evidence: `ci:${revision}` }],
              },
            },
          ]),
        );
      if (name === "already verified") {
        assert.deepStrictEqual((yield* db.blockers("parent")).gates, []);
        yield* settle("verified");
        yield* capture(false);
        assert.equal((yield* Effect.flip(settle("changed"))).message, "PENDING_GATE");
        yield* submitTransition("revision", 1);
        assert.equal((yield* Effect.flip(settle("regression"))).message, "PENDING_GATE");
        yield* submitTransition("revision", 0);
        assert.equal((yield* Effect.flip(settle("conflict"))).message, "PENDING_GATE");
        yield* db.advance("parent", "fixed");
        yield* submitTransition("fixed", 0);
        yield* settle("verified-transition");
        assert.deepStrictEqual(yield* sql`SELECT revision_id,status FROM core_gate`, [
          { revision_id: "fixed", status: "satisfied" },
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT automatic_passes_consumed FROM core_review_cycle`,
          [{ automatic_passes_consumed: 1 }],
        );
        return;
      }
      assert.equal((yield* Effect.flip(settle("no-check"))).message, "PENDING_GATE");
      if (name !== "failed check")
        assert.deepStrictEqual(yield* sql`SELECT * FROM core_check_result`, []);
      const verified = JSON.stringify([
        { ...entry, verification: [{ check: "contract", exitCode: 0, evidence: "ci:contract" }] },
      ]);
      yield* fs.writeFileString(path, verified);
      if (name === "failed check") {
        assert.equal((yield* Effect.flip(settle("conflict"))).message, "PENDING_GATE");
        assert.deepStrictEqual((yield* db.blockers("parent")).gates, [
          { gate_id: "review:parent" },
        ]);
        return;
      }
      if (name !== "clean") {
        assert.equal((yield* Effect.flip(settle("not-clean"))).message, "PENDING_GATE");
        assert.deepStrictEqual(yield* sql`SELECT state FROM core_review_cycle`, [
          { state: expired ? "reserved" : "inconclusive" },
        ]);
        if (name !== "incomplete" && !expired && name !== "changed during review") return;
        for (const [task, candidate] of [
          ["other", cleanReport],
          ["reviewer", { ...cleanReport, revision: "other" }],
          ["reviewer", { ...cleanReport, cycle: "other" }],
          ["reviewer", { ...cleanReport, complete: false }],
        ] as const) {
          yield* reconcile(task, candidate);
          assert.equal(
            (yield* Effect.flip(settle("invalid"))).message,
            "INVALID_REVIEW_RECONCILIATION",
          );
        }
        yield* reconcile("reviewer", cleanReport);
        assert.equal((yield* Effect.flip(settle("reconciled"))).message, "PENDING_GATE");
        assert.deepStrictEqual(
          yield* sql`SELECT c.state,c.automatic_passes_consumed,
          json_extract(e.payload_json,'$.evidence') AS original,
          json_extract(e.payload_json,'$.reconciliation.evidence') AS completion
          FROM core_review_cycle c JOIN core_event e ON e.event_id=c.finding_report_ref`,
          [
            {
              state: "completed",
              automatic_passes_consumed: 1,
              original: expired ? "deadline-disposition:reviewer" : "finish:reviewer",
              completion: "manual:1",
            },
          ],
        );
        if (name === "changed during review") {
          yield* submitTransition("revision", 0);
          assert.equal(
            (yield* Effect.flip(settle("no-baseline"))).message,
            "TARGETED_CHECK_REQUIRED",
          );
          yield* submitTransition("revision", 0, true);
          yield* settle("verified-transition");
          return;
        }
        yield* fs.writeFileString(path, verified);
      }
      yield* db.addGate({
        id: "external",
        objective: "parent",
        revision: "rev",
        authority: "forge",
        kind: "external_review",
      });
      assert.equal((yield* Effect.flip(settle("external"))).message, "PENDING_GATE");
      assert.deepStrictEqual((yield* db.blockers("parent")).gates, [{ gate_id: "external" }]);
      assert.deepStrictEqual(
        yield* sql`SELECT check_id,status,evidence_ref FROM core_check_result`,
        [{ check_id: "contract", status: "passed", evidence_ref: "ci:contract" }],
      );
      yield* db.resolve("forge", "external", "rev", "approval");
      yield* settle("done");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(policyLayer, NodeServices.layer)),
      Effect.provideService(HostProcess.Environment, environment),
    ),
  );
}

policyTest(
  "P3-02 P3-04 verified progress and Git rollback preserve the original baseline and unrelated edits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "iteration-"))),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const git = (...args: string[]) =>
          NodeChildProcess.execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
        git("init", "-q");
        NodeFS.writeFileSync(NodePath.join(root, "owned"), "green");
        git("add", "owned");
        const tree = git("write-tree");
        NodeFS.writeFileSync(NodePath.join(root, "owned"), "regressed");
        NodeFS.writeFileSync(NodePath.join(root, "other"), "user");
        return yield* Effect.gen(function* () {
          const { core, db, sql, pack } = yield* policyRig;
          yield* core.checkpoint("parent", "base", "rev", "baseline", []);
          yield* core.verify("parent", "baseline-check", "rev", "baseline", 0, "contract");
          const id = yield* pack.start("parent", 1, {
            name: "latency",
            unit: "ms",
            direction: "minimize",
            command: "bench",
            behavior_command: "test",
            checks: ["contract"],
            scope: "linux",
            environment: "host",
            revision: "rev",
            baseline: 100,
            target: 70,
            warmup: 1,
            repetitions: 3,
            tolerance: 2,
            max_iterations: 3,
            patience: 2,
            per_iteration: 10,
            budget: 30,
            checkpoint: "checkpoint:base",
            baseline_evidence: "report",
          });
          yield* core.verify("parent", "pass", tree, "log", 0, "contract");
          yield* core.checkpoint("parent", "green", tree, "measurement", []);
          yield* db.advance("parent", tree);
          const sample = {
            values: [999, 90, 89, 91],
            scope: "linux",
            environment: "host",
            cost: 10,
            checkpoint: "checkpoint:green",
            evidence: "measurement",
            cancelled: false,
          };
          const next = yield* pack.step(id, "parent", 0, 0, "pass", sample);
          assert.equal(next.gap, 20);
          assert.isTrue(yield* Effect.isFailure(pack.step(id, "parent", 0, 0, "pass", sample)));
          assert.deepStrictEqual(
            yield* sql`SELECT original_baseline,current_value,iteration,last_green_checkpoint_id FROM policy_optimization`,
            [
              {
                original_baseline: 100,
                current_value: 90,
                iteration: 1,
                last_green_checkpoint_id: "checkpoint:green",
              },
            ],
          );
          yield* core.verify("parent", "red", "bad", "log", 0, "contract");
          yield* db.advance("parent", "bad");
          const regressed = yield* pack.step(
            id,
            "parent",
            0,
            1,
            "red",
            { ...sample, values: [0, 115, 116, 117], checkpoint: "candidate-bad" },
            {
              fence: "executor-stopped",
              files: { owned: NodeCrypto.createHash("sha256").update("regressed").digest("hex") },
            },
          );
          assert.equal(regressed.outcome, "regressed");
          assert.equal(NodeFS.readFileSync(NodePath.join(root, "owned"), "utf8"), "green");
          assert.equal(NodeFS.readFileSync(NodePath.join(root, "other"), "utf8"), "user");
          assert.deepStrictEqual(
            yield* sql`SELECT state FROM core_outbox WHERE action_kind='policy.rollback'`,
            [{ state: "acknowledged" }],
          );
          assert.deepStrictEqual(yield* sql`SELECT current_revision_id FROM core_objective`, [
            { current_revision_id: tree },
          ]);
        }).pipe(
          Effect.provide(policyLayer),
          Effect.provideService(HostProcess.Environment, {
            ...environment,
            CANICODE_POLICY_WORKTREE: root,
          }),
        );
      }),
    ),
);
