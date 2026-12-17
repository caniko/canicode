import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RunAttemptId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EventStore from "./EventStore.ts";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import { make as makeOperatorRequests } from "../operatorRequests/OperatorRequests.ts";
import * as SqliteMaint from "../persistence/Services/SqliteMaintService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import type { Child } from "./CoreLedger.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Paperclip from "./PaperclipDispatchPolicy.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { pendingStoppedDelegatedTasks } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const paperclipSelection = {
  instanceId: ProviderInstanceId.make("ohmypi"),
  model: "openai-codex/gpt-6.3-astra",
  options: [{ id: "thinking", value: "medium" }],
};
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeLayerTest = (
  wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape,
  wrapProjectStore?: (
    store: ProjectStore.ProjectStoreV2["Service"],
  ) => ProjectStore.ProjectStoreV2["Service"],
) =>
  ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        WorktreeSetupTracker.layer,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EventStore.layer.pipe(Layer.provide(layerDatabase)),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        SqliteMaint.layer.pipe(Layer.provide(layerDatabase)),
        ProjectionMaintenance.layerFromMaintenance.pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(SqliteMaint.layer),
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-stop" },
          ProviderAdapterRegistry.layerFromAdapters([
            adapter,
            {
              ...adapter,
              instanceId: paperclipSelection.instanceId,
              driver: ProviderDriverKind.make("ohmypi"),
            },
          ]),
          {
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            ...(wrapProjectionStore === undefined ? {} : { wrapProjectionStore }),
            ...(wrapProjectStore === undefined ? {} : { wrapProjectStore }),
          },
        ),
      ),
    ),
    Layer.provideMerge(
      ServerSettings.layerTest({
        providerInstances: {
          [paperclipSelection.instanceId]: { driver: "ohmypi", enabled: true },
        },
      }),
    ),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );
const layerTest = makeLayerTest();

const encodeEffectRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

it.effect("Canix approvals leave the sidebar on dispatch and return only if requeued", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const threadId = ThreadId.make("thread:canix-ops");
    yield* createThread(threadId);
    const options = { stateDir, projection, orchestrator };
    const original = yield* makeOperatorRequests(options);
    const card = (txId: string) =>
      ({
        threadId,
        externalId: `ops:${txId}`,
        kind: "ops",
        privilege: "elevated-external",
        title: "Check deployment",
        metadata: { txId },
      }) as const;
    const first = yield* original.create(card("first"));
    const other = yield* original.create(card("other"));
    const directory = `${stateDir}/v2/state`;
    yield* fs.makeDirectory(directory, { recursive: true });
    const phase = (value: string) =>
      fs
        .writeFileString(`${directory}/next`, JSON.stringify({ phase: value }))
        .pipe(Effect.andThen(fs.rename(`${directory}/next`, `${directory}/first.json`)));
    yield* phase("running");
    const changes = yield* Queue.make<string>();
    const requests = yield* makeOperatorRequests({
      ...options,
      ops: { fs, spoolDir: stateDir },
      orchestrator: {
        dispatch: (command) =>
          orchestrator
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.type === "operator_request.record" &&
                command.request.requestId === first.requestId
                  ? Queue.offer(changes, command.request.status)
                  : Effect.void,
              ),
            ),
      },
    });
    const checkMarker = Effect.fnUntraced(function* (expected: string | null) {
      const memory = ProjectionStore.threadShellFromProjection(
        yield* projection.getThreadProjection(threadId),
      );
      const sql = (yield* projection.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(memory.pendingRuntimeRequest?.id ?? null, expected);
      assert.deepEqual(sql?.pendingRuntimeRequest, memory.pendingRuntimeRequest);
    });
    assert.equal(yield* Queue.take(changes), "active");
    yield* checkMarker(other.turnItemId!);
    assert.deepEqual((yield* requests.listPending({ threadId })).requests, [other]);
    yield* requests.resolve({ requestId: other.requestId, status: "declined", wakeThread: false });
    yield* checkMarker(null);
    yield* phase("pending");
    assert.equal(yield* Queue.take(changes), "pending");
    yield* checkMarker(first.turnItemId!);
    yield* phase("terminal");
    assert.equal(yield* Queue.take(changes), "active");
    yield* checkMarker(null);
    assert.isUndefined((yield* requests.status({ requestId: first.requestId })).receipt);
    const decision = yield* requests.resolve({
      externalId: first.externalId!,
      status: "submitted",
      decidedVia: "cli",
      wakeThread: false,
    });
    assert.equal(decision.receipt?.status, "submitted");
    yield* checkMarker(null);
    assert.deepEqual((yield* projection.getThreadProjection(threadId)).runs, []);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, NodeServices.layer, NodeCrypto.layer))),
);

it.effect("refreshing the inbox repairs a missed Canix dispatch without deciding the request", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const threadId = ThreadId.make("thread:import:missed-canix-dispatch");
    yield* createThread(threadId);
    const directory = `${stateDir}/v2/state`;
    yield* fs.makeDirectory(directory, { recursive: true });
    const requests = yield* makeOperatorRequests({
      stateDir,
      projection,
      orchestrator,
      ops: { fs, spoolDir: stateDir },
    });
    const card = yield* requests.create({
      threadId,
      externalId: "ops:missed",
      kind: "ops",
      privilege: "user",
      title: "Sign commit",
      metadata: { txId: "missed" },
    });
    const marker = Effect.map(
      projection.getShellSnapshot(),
      (snapshot) =>
        snapshot.threads.find((thread) => thread.id === threadId)?.pendingRuntimeRequest,
    );
    const markerId = RuntimeRequestId.make(card.turnItemId!);
    assert.equal((yield* marker)?.id, markerId);
    // Replace the directory so the original watch cannot see the new state file.
    yield* fs.rename(directory, `${directory}.old`);
    yield* fs.makeDirectory(directory);
    const phase = (value: string) =>
      fs.writeFileString(`${directory}/missed.json`, JSON.stringify({ phase: value }));
    for (const value of ["running", "indeterminate", "pre-dispatch-lock-busy", "terminal"]) {
      yield* phase(value);
      assert.deepEqual((yield* requests.listPending({ threadId })).requests, []);
      assert.equal(yield* marker, null);
      assert.isUndefined((yield* requests.status({ requestId: card.requestId })).receipt);
      yield* phase("pending");
      const pending = yield* requests.listPending({ threadId });
      assert.equal(pending.requests[0]?.requestId, card.requestId);
      assert.equal((yield* marker)?.id, markerId);
    }
    assert.deepEqual((yield* projection.getThreadProjection(threadId)).runs, []);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, NodeServices.layer, NodeCrypto.layer))),
);

it.effect("a pending operator request closes on Stop without a wake or a later answer", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-operator-request");
    const turnItemId = TurnItemId.make("item:stop-operator-request");
    yield* createWatchingThread(threadId, 42);
    yield* send(threadId, "Start work", "start_immediately");
    const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    assert.isDefined(run);
    const now = DateTime.formatIso(yield* DateTime.now);
    const request = {
      threadId,
      turnItemId,
      runId: run!.id,
      requestId: "stop-operator-request",
      kind: "custom",
      privilege: "user",
      title: "Confirm the next step",
      waitPolicy: { mode: "async" },
      status: "pending",
      createdAt: now,
      updatedAt: now,
    } as const;
    yield* orchestrator.dispatch({
      type: "operator_request.record",
      commandId: CommandId.make("record:stop-operator-request"),
      threadId,
      turnItemId,
      request,
    });
    assert.equal(
      (yield* projection.listOperatorRequests({ threadId }))[0]?.request.status,
      "pending",
    );
    assert.equal(
      (yield* projection.listOperatorRequests({ threadId }))[0]?.request.nodeId,
      run!.rootNodeId ?? undefined,
    );
    const otherThreadId = ThreadId.make("thread:operator-request-id-collision");
    yield* createWatchingThread(otherThreadId, 43);
    const collision = yield* orchestrator
      .dispatch({
        type: "operator_request.record",
        commandId: CommandId.make("record:operator-request-id-collision"),
        threadId: otherThreadId,
        turnItemId,
        request: { ...request, threadId: otherThreadId, requestId: "other-request" },
      })
      .pipe(Effect.flip);
    assert.equal(collision._tag, "OrchestratorDispatchError");
    assert.deepEqual(yield* projection.listOperatorRequests({ threadId: otherThreadId }), []);
    const stopped = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:operator-request"),
      threadId,
    });
    const closed = (yield* projection.listOperatorRequests({ threadId, includeTerminal: true }))[0];
    assert.equal(closed?.request.status, "cancelled");
    assert.isFalse(stopped.storedEvents.some(({ event }) => event.type === "message.updated"));
    const lateItem = TurnItemId.make("item:late-after-stop");
    const late = yield* orchestrator
      .dispatch({
        type: "operator_request.record",
        commandId: CommandId.make("record:late-after-stop"),
        threadId,
        turnItemId: lateItem,
        request: { ...request, turnItemId: lateItem, requestId: "late-after-stop" },
      })
      .pipe(Effect.flip);
    assert.equal(late._tag, "OrchestratorDispatchError");
    if (late._tag === "OrchestratorDispatchError") {
      assert.equal(late.cause, "Operator request target is not active.");
    }
    const retry = yield* orchestrator.dispatch({
      type: "operator_request.record",
      commandId: CommandId.make("late-answer:stop-operator-request"),
      threadId,
      turnItemId,
      request: { ...request, status: "submitted" },
      wake: {
        messageId: MessageId.make("message:late-operator-answer"),
        text: "Late answer",
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: "Late answer",
        },
      },
    });
    assert.deepEqual(retry.storedEvents, []);
    assert.deepEqual(
      (yield* projection.listOperatorRequests({ threadId, includeTerminal: true }))[0],
      closed,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("guarded Stop closes only cards from the stopped run and full Stop closes the rest", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:scoped-operator-stop");
    const now = yield* DateTime.now;
    const createCard = (requestId: string, runId?: RunId) =>
      orchestrator.dispatch({
        type: "operator_request.record",
        commandId: CommandId.make(`record:${requestId}`),
        threadId,
        turnItemId: TurnItemId.make(`item:${requestId}`),
        request: {
          ...(runId === undefined ? {} : { runId }),
          requestId,
          kind: "custom",
          privilege: "user",
          title: "Confirm the next step",
          waitPolicy: { mode: "async" },
          status: "pending",
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
        },
      });
    yield* createThread(threadId);
    yield* send(threadId, "Earlier run", "start_immediately");
    const earlier = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* createCard("earlier-card", earlier.id);
    yield* createCard("runless-card");
    yield* projection.apply({
      id: EventId.make("event:scoped-operator-stop:completed"),
      type: "run.updated",
      threadId,
      runId: earlier.id,
      occurredAt: now,
      payload: { ...earlier, status: "completed", startedAt: now, completedAt: now },
    });
    yield* send(threadId, "Active run", "start_immediately");
    const active = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* createCard("active-card", active.id);
    const options = { view: "activity", limit: 100 } as const;
    const full = yield* projection.getTimelinePage(threadId, options);
    const filtered = yield* projection.getTimelinePage(threadId, {
      ...options,
      operatorRequestThreadId: null,
    });
    assert.deepEqual(
      filtered.items.map((row) => row.sourceItemId),
      full.items
        .filter((row) => row.item.type !== "operator_request")
        .map((row) => row.sourceItemId),
    );
    assert.equal(filtered.totalItems, full.totalItems - 3);
    assert.deepEqual(
      (yield* projection.getTimelinePage(threadId, {
        ...options,
        operatorRequestThreadId: null,
        itemId: TurnItemId.make("item:runless-card"),
      })).items,
      [],
    );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:scoped-operator-request"),
      threadId,
      expectedRunId: active.id,
    });
    assert.deepEqual(
      (yield* projection.listOperatorRequests({ threadId }))
        .map(({ request }) => request.requestId)
        .sort(),
      ["earlier-card", "runless-card"],
    );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:full-operator-request"),
      threadId,
    });
    assert.deepEqual(yield* projection.listOperatorRequests({ threadId }), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an operator decision crossing its deadline commits expiry without a wake", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:overdue-operator-request");
    const turnItemId = TurnItemId.make("item:overdue-operator-request");
    yield* createWatchingThread(threadId, 44);
    const now = DateTime.formatIso(yield* DateTime.now);
    const request = {
      requestId: "overdue-operator-request",
      kind: "custom",
      privilege: "user",
      title: "Confirm the next step",
      waitPolicy: { mode: "async" },
      status: "pending",
      createdAt: now,
      updatedAt: now,
      expiresAt: now,
      metadata: { source: "thread-stop-fixture" },
    } as const;
    const command = { type: "operator_request.record", threadId, turnItemId } as const;
    yield* orchestrator.dispatch({
      ...command,
      commandId: CommandId.make("record:overdue-operator-request"),
      request,
    });
    const decided = yield* orchestrator.dispatch({
      ...command,
      commandId: CommandId.make("answer:overdue-operator-request"),
      request: { ...request, status: "submitted" },
      wake: {
        messageId: MessageId.make("message:overdue-operator-answer"),
        text: "Late answer",
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: "Late answer",
        },
      },
    });
    const [card] = yield* projection.listOperatorRequests({ threadId, includeTerminal: true });
    assert.equal(card?.request.status, "expired");
    assert.equal(card?.request.expiresAt, request.expiresAt);
    assert.deepEqual(card?.request.metadata, request.metadata);
    assert.deepEqual(
      decided.storedEvents.map(({ event }) => event.type),
      ["turn-item.updated"],
    );
  }).pipe(Effect.provide(layerTest)),
);

const createThread = (
  threadId: ThreadId,
  commandId = CommandId.make(`create:${threadId}`),
  paperclip = false,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projectId = ProjectId.make("project:thread-stop");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId,
      threadId,
      projectId,
      title: threadId,
      modelSelection: paperclip ? paperclipSelection : modelSelection,
      runtimeMode: paperclip ? Paperclip.runtimeMode : "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: paperclip ? "agent" : "user",
      creationSource: paperclip ? "mcp" : "web",
      ...(paperclip
        ? {
            paperclipPolicy: {
              rootThreadId: threadId,
              projectId,
              projectUpdatedAt: "2026-01-01T00:00:00Z",
              workspaceRoot: "/checkout",
              primary: paperclipSelection,
            },
          }
        : {}),
    });
  });

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string, role: "leaf" | "coordinator" = "leaf") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    const commandId = CommandId.make(`delegate:${task}`);
    if (role === "coordinator") {
      const core = yield* (yield* EventSink.EventSinkV2).core;
      const child: Child = {
        id: derive.delegatedTaskThread({ commandId }),
        node: derive.delegatedTaskNode({ commandId }),
        key: task,
        role,
        route: instanceId,
        effort: "medium",
        grant: null,
        scope: { isolation: "shared_workspace", paths: ["."] },
        permissions: "full-access",
        capability: instanceId,
        request: { task },
      };
      yield* core.reserve({
        parent: parentThreadId,
        id: commandId,
        revision: parentThreadId,
        grouped: false,
        children: [child],
      });
      yield* core.launch(parentThreadId, child);
    }
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId,
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect(
  "Paperclip Stop rejects another thread's run without changing state or emitting events",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const events = yield* EventStore.EventStoreV2;
      const threadId = ThreadId.make("thread:paperclip-stop");
      const otherThreadId = ThreadId.make("thread:other-stop");
      yield* createWatchingThread(threadId, 17);
      yield* createThread(otherThreadId);
      yield* send(otherThreadId, "Unrelated work", "start_immediately");
      const foreign = (yield* orchestrator.getThreadProjection(otherThreadId)).runs[0]!;
      yield* send(threadId, "Active work", "start_immediately");
      yield* send(threadId, "Queued work", "queue_after_active");
      const [active, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const activeRetry = yield* tracker.trackWorkspaceRetry(threadId, active!.id);
      const queuedRetry = yield* tracker.trackWorkspaceRetry(threadId, queued!.id);
      const sequence = yield* events.latestApplicationSequence;
      const commandId = CommandId.make("paperclip-stop-guarded");
      const rejected = yield* threads
        .dispatch({
          type: "thread.stop",
          commandId,
          threadId,
          expectedRunId: foreign.id,
        })
        .pipe(Effect.flip);
      assert.match(
        userFacingDispatchErrorMessage(rejected) ?? "",
        /Expected run .* is not in thread /,
      );
      assert.equal(yield* events.latestApplicationSequence, sequence);
      assert.isTrue(Option.isNone(yield* threads.getCommandReceipt(commandId)));
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["starting", "queued"],
        watched: [17],
      });

      assert.isFalse(yield* activeRetry.isStopped);
      assert.isFalse(yield* queuedRetry.isStopped);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId,
        threadId,
        expectedRunId: active!.id,
      });
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["interrupted", "queued"],
        watched: [],
      });
      assert.isTrue(yield* activeRetry.isStopped);
      assert.isFalse(yield* queuedRetry.isStopped);
      const queuedStopId = CommandId.make("paperclip-stop-queued");
      const stoppedSequence = yield* events.latestApplicationSequence;
      const queuedStop = yield* threads
        .dispatch({
          type: "thread.stop",
          threadId,
          commandId: queuedStopId,
          expectedRunId: queued!.id,
        })
        .pipe(Effect.flip);
      assert.match(userFacingDispatchErrorMessage(queuedStop) ?? "", /queued-run\.cancel/);
      assert.isTrue(Option.isNone(yield* threads.getCommandReceipt(queuedStopId)));
      assert.equal(yield* events.latestApplicationSequence, stoppedSequence);
      assert.isFalse(yield* queuedRetry.isStopped);
      assert.include(
        yield* threads.getPaperclipRunDrainState({ threadId, admittedRunId: queued!.id }),
        {
          admittedRunPresent: true,
          admittedRunStatus: "queued",
          admittedRunQueueHeld: false,
          drained: false,
        },
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Paperclip Stop rejects a terminal run while a newer run is active", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const events = yield* EventStore.EventStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:stale-paperclip-stop");
    yield* createWatchingThread(threadId, 17);
    yield* send(threadId, "Earlier admission", "start_immediately");
    const earlier = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stale-paperclip-stop:completed"),
      type: "run.updated",
      threadId,
      runId: earlier.id,
      occurredAt: now,
      payload: { ...earlier, status: "completed", startedAt: now, completedAt: now },
    });
    yield* send(threadId, "Newer admission", "start_immediately");
    yield* send(threadId, "Later admission", "queue_after_active");
    const before = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      before.runs.map(({ status }) => status),
      ["completed", "starting", "queued"],
    );
    const sequence = yield* events.latestApplicationSequence;
    const commandId = CommandId.make("paperclip-stop-stale");
    const rejected = yield* threads
      .dispatch({ type: "thread.stop", threadId, commandId, expectedRunId: earlier.id })
      .pipe(Effect.flip);
    assert.match(userFacingDispatchErrorMessage(rejected) ?? "", /cannot stop active run/);
    assert.equal(yield* events.latestApplicationSequence, sequence);
    assert.isTrue(Option.isNone(yield* threads.getCommandReceipt(commandId)));
    assert.isEmpty(yield* outbox.listByCommandId(commandId));
    assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "turn item",
  "roster only",
  "untagged before failed start",
  "untagged sole owner",
] as const)("guarded Stop respects ownership of %s detached work", (source) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:paperclip-stop-superseded");
    yield* createThread(threadId);
    yield* send(threadId, "Expected admission", "start_immediately");
    const original = yield* orchestrator.getThreadProjection(threadId);
    const run = original.runs[0]!;
    const oldAttempt = original.attempts[0]!;
    if (source !== "untagged before failed start" && source !== "untagged sole owner") {
      yield* send(threadId, "Other admission", "queue_after_active");
    }
    const otherRun = (yield* orchestrator.getThreadProjection(threadId)).runs[1];
    const turnId = ProviderTurnId.make("provider-turn:paperclip-stop-superseded");
    const now = yield* DateTime.now;
    const write = <E extends OrchestrationV2DomainEvent>(
      key: string,
      event: Omit<E, "id" | "threadId" | "occurredAt">,
    ) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:paperclip-stop-superseded:${key}`),
        threadId,
        occurredAt: now,
      } as E);
    const latestAttemptId = RunAttemptId.make("attempt:paperclip-stop-superseded:latest");
    yield* write("latest-attempt", {
      type: "run-attempt.updated",
      payload: { ...oldAttempt, id: latestAttemptId, attemptOrdinal: 2, status: "failed" },
    });
    yield* write("ended", {
      type: "run.updated",
      payload: {
        ...run,
        activeAttemptId: latestAttemptId,
        status: source === "untagged before failed start" ? "completed" : "failed",
        completedAt: now,
      },
    });
    yield* write("turn", {
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId: run.providerThreadId!,
        runAttemptId: oldAttempt.id,
        nodeId: run.rootNodeId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    const background = {
      id: TurnItemId.make("item:paperclip-stop-superseded"),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: turnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 10,
      type: "command_execution",
      status: "running",
      title: "Lingering command",
      input: "background work",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    const foreign = {
      ...background,
      id: TurnItemId.make("item:foreign"),
      runId: otherRun?.id ?? null,
      ordinal: 11,
    };
    const foreignTask = {
      taskId: "foreign",
      kind: "command",
      ...(otherRun === undefined ? {} : { runId: otherRun.id }),
    } as const;
    const untaggedTask = { taskId: "untagged", kind: "command" } as const;
    let expectedRun = run;
    if (source === "untagged before failed start") {
      yield* send(threadId, "Fails before provider start", "start_immediately");
      expectedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      assert.equal(expectedRun.providerThreadId, run.providerThreadId);
      yield* write("failed-start", {
        type: "run.updated",
        payload: { ...expectedRun, status: "failed", completedAt: now },
      });
      yield* write("untagged-background", {
        type: "turn-item.updated",
        payload: { ...background, runId: null },
      });
    }
    if (source === "untagged sole owner") {
      yield* write("untagged-background", {
        type: "turn-item.updated",
        payload: { ...background, runId: null },
      });
    }
    if (source === "turn item") {
      yield* write("background", { type: "turn-item.updated", payload: background });
    } else {
      const providerThread = original.providerThreads.find(
        ({ id }) => id === run.providerThreadId,
      )!;
      yield* write("roster", {
        type: "provider-thread.updated",
        payload: {
          ...providerThread,
          pendingBackgroundTasks:
            source === "untagged before failed start" || source === "untagged sole owner"
              ? [untaggedTask]
              : [{ ...foreignTask, taskId: "owned", runId: run.id }, foreignTask],
        },
      });
    }
    if (otherRun !== undefined) {
      yield* write("foreign", { type: "turn-item.updated", payload: foreign });
    }
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("paperclip-stop-superseded"),
      threadId,
      expectedRunId: expectedRun.id,
    });
    const { turnItems, providerThreads, runs } = yield* orchestrator.getThreadProjection(threadId);
    const interrupt = turnItems.find(
      ({ type, runId }) => type === "run_interrupt_request" && runId === expectedRun.id,
    );
    if (source === "untagged before failed start") {
      assert.equal(runs.at(-1)?.id, expectedRun.id);
      assert.equal(runs.at(-1)?.status, "failed");
      assert.equal(interrupt?.providerTurnId ?? null, null);
      assert.equal(turnItems.find(({ id }) => id === background.id)?.status, "running");
      assert.deepEqual(
        providerThreads.find(({ id }) => id === run.providerThreadId)?.pendingBackgroundTasks,
        [untaggedTask],
      );
      return;
    }
    if (source === "untagged sole owner") {
      assert.equal(turnItems.find(({ id }) => id === background.id)?.status, "interrupted");
      assert.deepEqual(
        providerThreads.find(({ id }) => id === run.providerThreadId)?.pendingBackgroundTasks,
        [],
      );
      assert.equal(interrupt?.providerTurnId, turnId);
      const runlessTurnId = ProviderTurnId.make("provider-turn:paperclip-stop-runless");
      yield* write("runless-turn", {
        type: "provider-turn.updated",
        payload: {
          id: runlessTurnId,
          providerThreadId: run.providerThreadId!,
          runAttemptId: null,
          nodeId: run.rootNodeId!,
          nativeTurnRef: null,
          ordinal: 2,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* write("runless-background", {
        type: "turn-item.updated",
        payload: { ...background, runId: null, providerTurnId: runlessTurnId, status: "running" },
      });
      yield* write("runless-roster", {
        type: "provider-thread.updated",
        payload: {
          ...original.providerThreads.find(({ id }) => id === run.providerThreadId)!,
          pendingBackgroundTasks: [untaggedTask],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("paperclip-settle-runless-sole"),
        threadId,
        providerThreadId: run.providerThreadId!,
        providerTurnId: runlessTurnId,
        expectedRunId: expectedRun.id,
      });
      const settledSole = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        settledSole.turnItems.find(({ id }) => id === background.id)?.status,
        "interrupted",
      );
      assert.deepEqual(
        settledSole.providerThreads.find(({ id }) => id === run.providerThreadId)
          ?.pendingBackgroundTasks,
        [],
      );
      yield* write("runless-background-2", {
        type: "turn-item.updated",
        payload: { ...background, runId: null, providerTurnId: runlessTurnId, status: "running" },
      });
      yield* write("runless-roster-2", {
        type: "provider-thread.updated",
        payload: {
          ...original.providerThreads.find(({ id }) => id === run.providerThreadId)!,
          pendingBackgroundTasks: [untaggedTask],
        },
      });
      yield* send(threadId, "Second non-queued run", "start_immediately");
      const secondRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* write("runless-second-completed", {
        type: "run.updated",
        payload: { ...secondRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("paperclip-settle-runless-shared"),
        threadId,
        providerThreadId: run.providerThreadId!,
        providerTurnId: runlessTurnId,
        expectedRunId: expectedRun.id,
      });
      const settledShared = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        settledShared.turnItems.find(({ id }) => id === background.id)?.status,
        "running",
      );
      assert.deepEqual(
        settledShared.providerThreads.find(({ id }) => id === run.providerThreadId)
          ?.pendingBackgroundTasks,
        [untaggedTask],
      );
      return;
    }
    if (source === "turn item") {
      assert.equal(turnItems.find(({ id }) => id === background.id)?.status, "interrupted");
    } else {
      assert.deepEqual(
        providerThreads.find(({ id }) => id === run.providerThreadId)?.pendingBackgroundTasks,
        [foreignTask],
      );
    }
    assert.equal(runs.find(({ id }) => id === otherRun?.id)?.status, "queued");
    assert.equal(turnItems.find(({ id }) => id === foreign.id)?.status, "running");
    assert.equal(interrupt?.providerTurnId, turnId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("guarded Stop cancels only the expected run's pending link card", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-link-cards");
    yield* createThread(threadId);
    yield* send(threadId, "Earlier admission", "start_immediately");
    const earlier = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-link-cards:earlier-completed"),
      type: "run.updated",
      threadId,
      runId: earlier.id,
      occurredAt: now,
      payload: { ...earlier, status: "completed", completedAt: now },
    });
    yield* send(threadId, "Expected admission", "start_immediately");
    const expected = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
    for (const run of [earlier, expected]) {
      yield* projections.apply({
        id: EventId.make(`event:stop-link-cards:${run.id}`),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:stop-link-cards:${run.id}`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 100 + run.ordinal,
          type: "link_request",
          title: "Link environment",
          reason: "Use the linked environment.",
          status: "waiting",
          linkStatus: "pending",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });
    }
    const readCards = orchestrator
      .getThreadProjection(threadId)
      .pipe(
        Effect.map(({ turnItems }) => turnItems.filter((item) => item.type === "link_request")),
      );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-link-cards:guarded"),
      threadId,
      expectedRunId: expected.id,
    });
    const guarded = yield* readCards;
    assert.include(
      guarded.find(({ runId }) => runId === expected.id),
      {
        status: "cancelled",
        linkStatus: "cancelled",
      },
    );
    assert.include(
      guarded.find(({ runId }) => runId === earlier.id),
      {
        status: "waiting",
        linkStatus: "pending",
      },
    );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-link-cards:unguarded"),
      threadId,
    });
    assert.include(
      (yield* readCards).find(({ runId }) => runId === earlier.id),
      {
        status: "cancelled",
        linkStatus: "cancelled",
      },
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "guarded Stop leaves unrelated child work untouched (child restarted: %s)",
  (restarted) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:guarded-delegation");
      yield* createThread(threadId);
      yield* send(threadId, "First parent", "start_immediately");
      const otherChild = yield* delegate(threadId, "Other child");
      yield* send(otherChild, "Other child follow-up", "queue_after_active");
      const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:guarded-delegation:first-ended"),
        type: "run.updated",
        threadId,
        runId: first.id,
        occurredAt: now,
        payload: { ...first, status: "completed", completedAt: now },
      });
      yield* send(threadId, "Second parent", "start_immediately");
      const expected = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      const expectedChild = yield* delegate(threadId, "Expected child");
      if (restarted) {
        let source = (yield* orchestrator.getThreadRecords(expectedChild, ["runs"])).runs[0]!;
        for (const step of [1, 2]) {
          const { delegatedTaskId: _taskId, ...untagged } = source;
          yield* projections.apply({
            id: EventId.make(`event:guarded-delegation:restart:${step}`),
            type: "run.updated",
            threadId: expectedChild,
            runId: source.id,
            occurredAt: now,
            payload: { ...untagged, status: "cancelled", completedAt: now },
          });
          const sourceRunId = source.id;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`guarded-delegation:continue:${step}`),
            threadId: expectedChild,
            messageId: MessageId.make(`message:guarded-delegation:continue:${step}`),
            text: "Continue the delegated task.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: source.id,
          });
          source = (yield* orchestrator.getThreadRecords(expectedChild, ["runs"])).runs.at(-1)!;
          assert.equal(source.restartContinuationOfRunId, sourceRunId);
          assert.isUndefined(source.delegatedTaskId);
          assert.equal(source.status, "starting");
        }
      }
      yield* send(expectedChild, "Independent follow-up", "queue_after_active");
      const commandId = CommandId.make("guarded-delegation:stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId,
        commandId,
        expectedRunId: expected.id,
      });
      const firstStart = (yield* outbox.listByCommandId(
        CommandId.make(`send:${threadId}:First parent`),
      )).find(({ request }) => request.type === "provider-turn.start");
      assert.equal(firstStart?.status, "pending");
      const request = (yield* outbox.listByCommandId(commandId)).find(
        ({ request }) => request.type === "delegated-tasks.stop",
      )?.request;
      if (request?.type !== "delegated-tasks.stop")
        return yield* Effect.die("Missing delegated Stop");
      yield* threads.stopDelegatedTasks({
        threadId,
        commandId,
        runId: request.expectedRunId,
      });
      assert.deepEqual(
        (yield* threadState(expectedChild)).runs,
        restarted ? ["cancelled", "cancelled", "interrupted", "queued"] : ["interrupted", "queued"],
      );
      assert.deepEqual((yield* threadState(otherChild)).runs, ["starting", "queued"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Paperclip receipt lookup resolves committed start and send without replaying either",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const events = yield* EventStore.EventStoreV2;
      const start = { action: "start", requestId: "lost-launch-response" } as const;
      const commandId = Paperclip.startAdmissionCommandId(start.requestId);
      const threadId = ThreadId.make(commandId);
      const next = { action: "send", threadId, requestId: "lost-send-response" } as const;
      const absent = { found: false, threadId: null, admittedRunId: null };
      const beforeCreate = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(start), absent);
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(next), absent);
      assert.equal(yield* events.latestApplicationSequence, beforeCreate);
      const ordinary = { action: "start", requestId: "ordinary-launch" } as const;
      const ordinaryCommand = Paperclip.startAdmissionCommandId(ordinary.requestId);
      const ordinaryThread = ThreadId.make(ordinaryCommand);
      yield* createThread(ordinaryThread, ordinaryCommand);
      const ordinarySend = {
        action: "send",
        requestId: "ordinary-send",
        threadId: ordinaryThread,
      } as const;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        ...Paperclip.admissionSendIds(ordinaryThread, ordinarySend.requestId),
        threadId: ordinaryThread,
        text: "Not admitted",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(ordinary), absent);
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(ordinarySend), absent);
      const misbound = { action: "start", requestId: "misbound-launch" } as const;
      yield* createThread(
        ThreadId.make("different-paperclip-root"),
        Paperclip.startAdmissionCommandId(misbound.requestId),
        true,
      );
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(misbound), absent);
      yield* createThread(threadId, commandId, true);
      const afterCreate = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(start), {
        found: true,
        threadId,
        admittedRunId: null,
      });
      assert.deepEqual(
        yield* threads.getPaperclipAdmissionReceipt({ ...start, threadId: ordinaryThread }),
        absent,
      );
      assert.equal(yield* events.latestApplicationSequence, afterCreate);

      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: Paperclip.initialMessageCommandId(commandId),
          messageId: MessageId.make(commandId),
          threadId,
          text: "Initial",
          attachments: [],
          dispatchMode: { type: "defer_start", workspaceStrategy: { type: "root" } },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.provideService(Paperclip.AuthorizedMessageThread, threadId));
      const sent = yield* threads
        .sendToThread({
          ...Paperclip.admissionSendIds(threadId, next.requestId),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          text: "Continue",
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.provideService(Paperclip.AuthorizedMessageThread, threadId));
      const initialRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      // Queue promotion moves the visible message but retains the original admitted run.
      yield* projections.apply({
        id: EventId.make("event:paperclip-send-rehomed"),
        type: "message.updated",
        threadId,
        runId: initialRun.id,
        occurredAt: yield* DateTime.now,
        payload: { ...sent.message, runId: initialRun.id },
      });
      const afterSend = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(start), {
        found: true,
        threadId,
        admittedRunId: initialRun.id,
      });
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(next), {
        found: true,
        threadId,
        admittedRunId: sent.run.id,
      });
      assert.deepEqual(
        yield* threads.getPaperclipAdmissionReceipt({ ...next, threadId: ThreadId.make("other") }),
        absent,
      );
      assert.equal(yield* events.latestApplicationSequence, afterSend);

      const steer = { action: "send", threadId, requestId: "lost-steer-response" } as const;
      const ids = Paperclip.admissionSendIds(threadId, steer.requestId);
      const now = yield* DateTime.now;
      const message = {
        ...sent.message,
        id: ids.messageId,
        runId: initialRun.id,
        text: "Direct steer",
      };
      yield* sink.commitCommand({
        commandId: ids.commandId,
        commandType: "message.dispatch",
        threadId,
        acceptedAt: now,
        events: [
          {
            id: EventId.make("event:direct-steer"),
            type: "message.updated",
            threadId,
            occurredAt: now,
            runId: initialRun.id,
            payload: message,
          },
        ],
        effects: [],
      });
      const successor = RunId.make("run:unread-steer-successor");
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:requeued-steer-run"),
            type: "run.created",
            threadId,
            runId: successor,
            occurredAt: now,
            payload: {
              ...sent.run,
              id: successor,
              ordinal: sent.run.ordinal + 1,
              userMessageId: ids.messageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            },
          },
          {
            id: EventId.make("event:requeued-steer-message"),
            type: "message.updated",
            threadId,
            runId: successor,
            occurredAt: now,
            payload: { ...message, runId: successor },
          },
        ],
      });
      const afterSteer = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(steer), {
        found: true,
        threadId,
        admittedRunId: initialRun.id,
      });
      assert.equal(yield* events.latestApplicationSequence, afterSteer);

      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");
      assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(steer), {
        found: true,
        threadId,
        admittedRunId: initialRun.id,
      });
      const sql = yield* SqlClient.SqlClient;
      const replaySend = threads
        .sendToThread({
          ...ids,
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          text: message.text,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.provideService(Paperclip.AuthorizedMessageThread, threadId));
      const beforePrune = yield* replaySend;
      assert.equal(beforePrune.run.id, successor);
      assert.equal(beforePrune.originalRunId, initialRun.id);

      yield* sql`DELETE FROM orchestration_events WHERE command_id = ${ids.commandId}`;
      const replay = yield* replaySend;
      assert.equal(replay.run.id, successor);
      assert.isTrue(replay.originalRunIdPruned);
      assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(steer), {
        found: true,
        threadId,
        admittedRunId: null,
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Paperclip receipt does not confirm a hard-deleted root", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const maintenance = yield* SqliteMaint.SqliteMaintService;
    const start = { action: "start", requestId: "purged-launch" } as const;
    const commandId = Paperclip.startAdmissionCommandId(start.requestId);
    const threadId = ThreadId.make(commandId);
    yield* createThread(threadId, commandId, true);
    assert.isTrue((yield* threads.getPaperclipAdmissionReceipt(start)).found);
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete:paperclip"),
      threadId,
    });
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* outbox.cancelUnsettled({
      threadId,
      effectTypes: ["scheduled-tasks.cleanup", "terminal.cleanup", "preview.cleanup"],
      reason: "Cleanup services are not running in this fixture.",
    });
    assert.isAbove(yield* maintenance.hardDelete(threadId), 0);
    assert.equal(
      Option.getOrUndefined(yield* threads.getCommandReceipt(commandId))?.status,
      "accepted",
    );
    assert.deepEqual(yield* threads.getPaperclipAdmissionReceipt(start), {
      found: false,
      threadId: null,
      admittedRunId: null,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["thread.archive", "terminal.cleanup"],
  ["thread.delete", "terminal.cleanup"],
  ["thread.delete", "provider-session.detach"],
] as const)(
  "Paperclip drain includes family work after %s hides a child with failed %s",
  ([type, teardown]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("thread:drain-hidden-family");
      const childId = ThreadId.make("thread:hidden-family-child");
      yield* createThread(threadId, undefined, true);
      yield* send(threadId, "Root admission", "start_immediately").pipe(
        Effect.provideService(Paperclip.AuthorizedMessageThread, threadId),
      );
      const {
        thread,
        runs: [run],
      } = yield* orchestrator.getThreadProjection(threadId);
      const { paperclipPolicy, ...childThread } = thread;
      assert.equal(paperclipPolicy?.rootThreadId, threadId);
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:drain-hidden-family:root-completed"),
        type: "run.updated",
        threadId,
        runId: run!.id,
        occurredAt: now,
        payload: { ...run!, status: "completed", startedAt: now, completedAt: now },
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start", "thread-title.generate"],
        reason: "The root admission is already settled in this fixture.",
      });
      yield* projections.apply({
        id: EventId.make("event:drain-hidden-family:child-created"),
        type: "thread.created",
        threadId: childId,
        occurredAt: now,
        payload: {
          ...childThread,
          id: childId,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        },
      });
      const readDrain = threads.getPaperclipRunDrainState({ threadId, admittedRunId: run!.id });
      assert.include(yield* readDrain, { liveFamilyThreadCount: 0, drained: true });

      const enqueueCleanup = (key: string, request: OrchestrationEffectRequestV2) =>
        outbox.enqueue([
          {
            id: `effect:drain-hidden-family:${key}`,
            commandId: CommandId.make(`command:drain-hidden-family:${key}`),
            threadId: childId,
            request,
          },
        ]);
      const workerId = "teardown";
      const claimCleanup = outbox.claimNext({ workerId }).pipe(Effect.map(Option.getOrThrow));
      const failedRequest =
        teardown === "terminal.cleanup"
          ? ({ type: teardown } as const)
          : ({
              type: teardown,
              providerSessionId: ProviderSessionId.make("session:A"),
              revokeMcpCredential: true,
            } as const);
      yield* enqueueCleanup("earlier-success", failedRequest);
      const earlier = yield* claimCleanup;
      assert.isTrue(yield* outbox.succeed({ effectId: earlier.id, workerId }));

      const commandId = CommandId.make(`hide-family-child:${type}`);
      yield* orchestrator.dispatch({ type, threadId: childId, commandId });
      const hidden = (yield* orchestrator.getThreadRecords(childId, [])).thread;
      assert.isNotNull(type === "thread.archive" ? hidden.archivedAt : hidden.deletedAt);
      if (teardown === "provider-session.detach") {
        yield* enqueueCleanup("failed-detach", failedRequest);
      }
      const effects = yield* outbox.listByCommandId(commandId);
      assert.isNotEmpty(effects);
      const cleanupCount = effects.length + Number(teardown === "provider-session.detach");
      for (let index = 0; index < cleanupCount; index++) {
        assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
        const claimed = yield* claimCleanup;
        assert.equal(claimed.threadId, childId);
        assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
        if (claimed.request.type === teardown) {
          assert.isTrue(
            yield* outbox.fail({ effectId: claimed.id, workerId, error: "Cleanup failed" }),
          );
        } else {
          assert.isTrue(yield* outbox.succeed({ effectId: claimed.id, workerId }));
        }
      }
      assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });

      yield* enqueueCleanup(
        "non-matching",
        teardown === "terminal.cleanup"
          ? { type: "preview.cleanup" }
          : {
              type: teardown,
              providerSessionId: ProviderSessionId.make("session:B"),
              revokeMcpCredential: true,
            },
      );
      const different = yield* claimCleanup;
      assert.isTrue(yield* outbox.succeed({ effectId: different.id, workerId }));
      assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      if (failedRequest.type === "provider-session.detach") {
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(
          yield* sql`
          SELECT json_type(payload_json, '$.revokeMcpCredential') AS jsonType,
            json_extract(payload_json, '$.revokeMcpCredential') AS extracted
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = 'effect:drain-hidden-family:failed-detach'
        `,
          [{ jsonType: "true", extracted: 1 }],
        );
        yield* enqueueCleanup("without-revocation", {
          type: "provider-session.detach",
          providerSessionId: failedRequest.providerSessionId,
        });
        const withoutRevocation = yield* claimCleanup;
        assert.isTrue(yield* outbox.succeed({ effectId: withoutRevocation.id, workerId }));
        assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
        yield* enqueueCleanup("handoff-skipped", {
          type: "provider-session.detach",
          providerSessionId: failedRequest.providerSessionId,
          handoffRunId: run!.id,
          revokeMcpCredential: true,
        });
        const handoffSkipped = yield* claimCleanup;
        assert.isTrue(yield* outbox.succeed({ effectId: handoffSkipped.id, workerId }));
        assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      }
      if (type === "thread.delete") {
        assert.equal(yield* projectionMaintenance.purgeDeletedThread(childId), 0);
        assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      }

      yield* enqueueCleanup("recovery", failedRequest);
      const recovery = yield* claimCleanup;
      assert.isTrue(yield* outbox.succeed({ effectId: recovery.id, workerId }));
      assert.include(yield* readDrain, { liveFamilyThreadCount: 0, drained: true });
      yield* TestClock.adjust("8 days");
      yield* outbox.pruneSettled;
      assert.isEmpty(
        yield* outbox.listByCommandId(CommandId.make("command:drain-hidden-family:non-matching")),
      );
      assert.isEmpty(
        yield* outbox.listByCommandId(
          CommandId.make("command:drain-hidden-family:without-revocation"),
        ),
      );
      assert.isEmpty(
        yield* outbox.listByCommandId(
          CommandId.make("command:drain-hidden-family:handoff-skipped"),
        ),
      );
      assert.include(yield* readDrain, { liveFamilyThreadCount: 0, drained: true });

      const item = {
        id: TurnItemId.make("item:drain-hidden-family:command"),
        threadId: childId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        type: "command_execution",
        title: "Background command",
        input: "sleep",
        output: "",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      } as const;
      yield* projections.apply({
        id: EventId.make("event:drain-hidden-family:work-running"),
        type: "turn-item.updated",
        threadId: childId,
        occurredAt: now,
        payload: item,
      });
      assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      if (type === "thread.delete") {
        assert.equal(yield* projectionMaintenance.purgeDeletedThread(childId), 0);
        assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      }
      yield* projections.apply({
        id: EventId.make("event:drain-hidden-family:work-completed"),
        type: "turn-item.updated",
        threadId: childId,
        occurredAt: now,
        payload: { ...item, status: "completed", completedAt: now, exitCode: 0 },
      });
      const subagent = {
        id: NodeId.make("node:drain-hidden-family:subagent"),
        threadId: childId,
        runId: null,
        parentNodeId: run!.rootNodeId!,
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Running native subagent",
        title: "Running native subagent",
        model: null,
        result: null,
        status: "running",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      } as const;
      yield* projections.apply({
        id: EventId.make("event:drain-hidden-family:subagent-running"),
        type: "subagent.updated",
        threadId: childId,
        nodeId: subagent.id,
        occurredAt: now,
        payload: subagent,
      });
      assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      if (type === "thread.delete") {
        assert.equal(yield* projectionMaintenance.purgeDeletedThread(childId), 0);
        assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      }
      yield* projections.apply({
        id: EventId.make("event:drain-hidden-family:subagent-completed"),
        type: "subagent.updated",
        threadId: childId,
        nodeId: subagent.id,
        occurredAt: now,
        payload: { ...subagent, status: "completed", completedAt: now },
      });
      assert.include(yield* readDrain, { liveFamilyThreadCount: 0, drained: true });
      if (type === "thread.delete") {
        assert.isAbove(yield* projectionMaintenance.purgeDeletedThread(childId), 0);
        assert.include(yield* readDrain, { liveFamilyThreadCount: 0, drained: true });
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a sync answer before create's reread clears the Paperclip drain blocker", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:drain-sync-answer");
    const requestId = "drain-sync-answer";
    yield* createThread(threadId, undefined, true);
    yield* send(threadId, "Root admission", "start_immediately").pipe(
      Effect.provideService(Paperclip.AuthorizedMessageThread, threadId),
    );
    const {
      runs: [run],
    } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
    const published = yield* Deferred.make<void>();
    const reread = yield* Deferred.make<void>();
    const fs = yield* FileSystem.FileSystem;
    const requests = yield* makeOperatorRequests({
      stateDir: yield* fs.makeTempDirectoryScoped({ prefix: "t3-drain-sync-" }),
      desktop: { getUid: () => 1000 },
      projection,
      orchestrator: {
        dispatch: (command) =>
          orchestrator
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.type === "operator_request.record" && command.request.status === "pending"
                  ? Deferred.succeed(published, undefined).pipe(
                      Effect.andThen(Deferred.await(reread)),
                    )
                  : Effect.void,
              ),
            ),
      },
    });
    const waiting = yield* requests
      .create({
        requestId,
        threadId,
        runId: run!.id,
        title: "Confirm the next step",
        kind: "custom",
        privilege: "user",
        waitPolicy: { mode: "sync" },
      })
      .pipe(Effect.forkChild);
    yield* Deferred.await(published);
    const readDrain = threads.getPaperclipRunDrainState({ threadId, admittedRunId: run!.id });
    const { answer, beforeReread } = yield* Effect.gen(function* () {
      const answer = yield* requests.resolve({ requestId, threadId, status: "submitted" });
      const now = yield* DateTime.now;
      yield* projection.apply({
        id: EventId.make("event:drain-sync-answer:completed"),
        type: "run.updated",
        threadId,
        runId: run!.id,
        occurredAt: now,
        payload: { ...run!, status: "completed", completedAt: now },
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start", "thread-title.generate"],
        reason: "The admission is already settled in this fixture.",
      });
      return { answer, beforeReread: yield* readDrain };
    }).pipe(Effect.ensuring(Deferred.succeed(reread, undefined)));
    assert.isFalse(beforeReread.drained);
    assert.deepEqual(yield* Fiber.join(waiting), answer);
    assert.isTrue((yield* readDrain).drained);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, NodeServices.layer, NodeCrypto.layer))),
);

const operatorWakeReplaySources = [
  "disconnect",
  "startup",
  "startup scan",
  "legacy startup",
  "project read",
  "project missing",
] as const;

it.effect.each(operatorWakeReplaySources)(
  "settles a durable operator wake with the correct receipt on %s",
  (source) => {
    const threadId = ThreadId.make(`thread:wake-replay:${source}`);
    const turnItemId = TurnItemId.make(`item:wake-replay:${source}`);
    const requestId = `wake-replay:${source}`;
    let remainingFailures = 0;
    let failProjectRead = false;
    const layer = makeLayerTest(
      (store) => ({
        ...store,
        getTurnItem: (input) =>
          Effect.suspend(() => {
            if (input.itemId !== turnItemId || remainingFailures === 0)
              return store.getTurnItem(input);
            remainingFailures--;
            return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
          }),
      }),
      source === "project read" || source === "project missing"
        ? (store) => ({
            ...store,
            get: (projectId, options) =>
              Effect.suspend(() => {
                if (!failProjectRead) return store.get(projectId, options);
                failProjectRead = false;
                return Effect.fail(
                  new ProjectStore.ProjectStoreV2Error({ operation: "get", cause: "Read failed" }),
                );
              }),
          })
        : undefined,
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wake-replay-" });
      yield* createThread(threadId);
      if (source === "project read") {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const workspaceRoot = yield* checkpointWorkspace("wake-replay-project");
        const at = DateTime.formatIso(yield* DateTime.now);
        const projectId = ProjectId.make("project:thread-stop");
        yield* projects.apply({
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          sequence: 1,
          eventId: EventId.make("event:wake-replay-project:created"),
          type: "project.created",
          payload: {
            projectId,
            title: "Wake replay project",
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      const published = yield* Deferred.make<void>();
      const reread = yield* Deferred.make<void>();
      const attempts = yield* Queue.unbounded<{ commandId: CommandId; committed: boolean }>();
      const acknowledged = yield* Deferred.make<void>();
      let failStartupScan = false;
      const open = makeOperatorRequests({
        stateDir,
        desktop: { getUid: () => 1000 },
        projection: {
          listOperatorRequests: (input) =>
            Effect.suspend(() => {
              if (!failStartupScan || !input.includePendingFallbackWakes)
                return projection.listOperatorRequests(input);
              failStartupScan = false;
              return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
            }),
        },
        orchestrator: {
          dispatch: (command) => {
            const dispatch = orchestrator.dispatch(command);
            if (command.type !== "operator_request.record") return dispatch;
            if (command.wakeOnly === true) {
              if (command.wake === undefined)
                return dispatch.pipe(Effect.tap(() => Deferred.succeed(acknowledged, undefined)));
              return dispatch.pipe(
                Effect.onExit((exit) =>
                  Queue.offer(attempts, {
                    commandId: command.commandId,
                    committed: Exit.isSuccess(exit),
                  }),
                ),
              );
            }
            return command.request.status !== "pending"
              ? dispatch
              : dispatch.pipe(
                  Effect.tap(() =>
                    Deferred.succeed(published, undefined).pipe(
                      Effect.andThen(Deferred.await(reread)),
                    ),
                  ),
                );
          },
        },
      });
      const input = {
        threadId,
        turnItemId,
        requestId,
        title: "Confirm the next step",
        kind: "custom",
        privilege: "user",
        waitPolicy: { mode: "sync" },
      } as const;
      if (source === "disconnect") {
        const requests = yield* open;
        const waiting = yield* requests.create(input).pipe(Effect.forkChild);
        yield* Deferred.await(published);
        waiting.interruptUnsafe();
        yield* requests.resolve({ requestId, threadId, status: "submitted" });
        remainingFailures = 2;
        yield* Deferred.succeed(reread, undefined);
        yield* Fiber.await(waiting);
      } else {
        const now = DateTime.formatIso(yield* DateTime.now);
        const command = { type: "operator_request.record", threadId, turnItemId } as const;
        const pending = { ...input, status: "pending", createdAt: now, updatedAt: now } as const;
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("wake-replay:publish"),
          request: pending,
        });
        const resolution = yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("wake-replay:resolve"),
          request: {
            ...pending,
            status: "submitted",
            receipt: { status: "submitted", decidedAt: now, decidedVia: "external" },
          },
          fallbackWakePending: true,
        });
        if (source === "legacy startup") {
          const event = resolution.storedEvents[0]?.event;
          if (event?.type !== "turn-item.updated" || event.payload.type !== "operator_request")
            throw new Error("Missing operator request decision");
          const { fallbackWakeModeLimit: _, ...legacyCard } = event.payload;
          yield* projection.apply({ ...event, payload: legacyCard });
        } else {
          const [card] = yield* projection.listOperatorRequests({
            threadId,
            includePendingFallbackWakes: true,
          });
          assert.equal(card?.fallbackWakeModeLimit, "unrestricted");
        }
        remainingFailures = source === "startup" ? 2 : 0;
        failProjectRead = source === "project read";
        if (source === "startup scan") {
          failStartupScan = true;
          yield* TestClock.testClockWith((clock) =>
            open.pipe(Effect.provideService(Clock.Clock, { ...clock, sleep: clock.adjust })),
          );
          assert.isFalse(failStartupScan);
        } else {
          yield* open;
        }
      }

      if (source === "legacy startup") {
        yield* Deferred.await(acknowledged);
        const [card] = yield* projection.listOperatorRequests({ threadId, includeTerminal: true });
        assert.equal(card?.request.status, "submitted");
        assert.isUndefined(card?.fallbackWakePending);
        const messageId = MessageId.make(`message:operator-request:${requestId}`);
        assert.isFalse((yield* projection.getMessagesById(threadId, [messageId])).has(messageId));
        return;
      }

      const { commandId, committed } = yield* Queue.take(attempts);
      assert.equal(committed, source === "startup scan");
      if (source === "project missing") {
        yield* Deferred.await(acknowledged);
        assert.equal(
          Option.getOrThrow(yield* receipts.getByCommandId(commandId)).status,
          "rejected",
        );
        assert.deepEqual(
          yield* projection.listOperatorRequests({
            threadId,
            includePendingFallbackWakes: true,
          }),
          [],
        );
        const messageId = MessageId.make(`message:operator-request:${requestId}`);
        assert.isFalse((yield* projection.getMessagesById(threadId, [messageId])).has(messageId));
        return;
      }
      const pendingWakes = projection.listOperatorRequests({
        threadId,
        includePendingFallbackWakes: true,
      });
      if (!committed) {
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
        assert.isTrue((yield* pendingWakes)[0]?.fallbackWakePending);
        yield* TestClock.adjust("100 millis");
        if (source !== "project read") {
          assert.deepEqual(yield* Queue.take(attempts), { commandId, committed: false });
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
          yield* TestClock.adjust("200 millis");
        }
        assert.deepEqual(yield* Queue.take(attempts), { commandId, committed: true });
      }
      assert.equal(Option.getOrThrow(yield* receipts.getByCommandId(commandId)).status, "accepted");
      assert.deepEqual(yield* pendingWakes, []);
      const messageId = MessageId.make(`message:operator-request:${requestId}`);
      assert.equal(
        (yield* projection.getMessagesById(threadId, [messageId])).get(messageId)?.text,
        `Operator request ${requestId} was submitted.`,
      );
      if (source === "startup scan") {
        yield* open;
        assert.equal(yield* Queue.size(attempts), 0);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layer,
          ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    );
  },
);

it.effect.each(["runtime", "interaction"] as const)(
  "suppresses a startup fallback when the thread's %s mode was raised after the answer",
  (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wake-mode-limit-" });
      const threadId = ThreadId.make(`thread:wake-mode-limit:${mode}`);
      const requestId = `wake-mode-limit:${mode}`;
      const limit = { runtimeMode: "approval-required", interactionMode: "plan" } as const;
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("wake-mode-limit:lower-runtime"),
        threadId,
        runtimeMode: limit.runtimeMode,
      });
      yield* orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("wake-mode-limit:lower-interaction"),
        threadId,
        interactionMode: limit.interactionMode,
      });
      const published = yield* Deferred.make<void>();
      const reread = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const options = { stateDir, projection, desktop: { getUid: () => 1000 } };
      const requests = yield* makeOperatorRequests({
        ...options,
        orchestrator: {
          dispatch: (command) =>
            orchestrator
              .dispatch(command)
              .pipe(
                Effect.tap(() =>
                  command.type === "operator_request.record" && command.request.status === "pending"
                    ? Deferred.succeed(published, undefined).pipe(
                        Effect.andThen(Deferred.await(reread)),
                      )
                    : Effect.void,
                ),
              ),
        },
      });
      const waiting = yield* requests
        .create({
          threadId,
          requestId,
          title: "Confirm the next step",
          kind: "custom",
          privilege: "user",
          waitPolicy: { mode: "sync" },
        })
        .pipe(Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Deferred.await(published);
        yield* requests
          .resolve({ requestId, threadId, status: "submitted" })
          .pipe(Effect.provideService(DispatchModeLimit, limit));
        const lookup = { threadId, includePendingFallbackWakes: true } as const;
        assert.equal((yield* projection.listOperatorRequests(lookup)).length, 1);
        const command = { commandId: CommandId.make("wake-mode-limit:raise"), threadId };
        yield* orchestrator.dispatch(
          mode === "runtime"
            ? { ...command, type: "thread.runtime-mode.set", runtimeMode: "full-access" }
            : { ...command, type: "thread.interaction-mode.set", interactionMode: "default" },
        );
        // A fresh service recovers from the stored card, not the original waiter's context.
        yield* makeOperatorRequests({
          ...options,
          orchestrator: {
            dispatch: (command) =>
              orchestrator
                .dispatch(command)
                .pipe(
                  Effect.tap(() =>
                    command.type === "operator_request.record" && command.wakeOnly === true
                      ? Deferred.succeed(settled, undefined)
                      : Effect.void,
                  ),
                ),
          },
        });
        yield* Deferred.await(settled);
        assert.deepEqual(yield* projection.listOperatorRequests(lookup), []);
        const messageId = MessageId.make(`message:operator-request:${requestId}`);
        assert.isFalse((yield* projection.getMessagesById(threadId, [messageId])).has(messageId));
      }).pipe(Effect.ensuring(Deferred.succeed(reread, undefined)));
      assert.equal((yield* Fiber.join(waiting)).status, "submitted");
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["checkpoint.capture", "attachment.cleanup"] as const)(
  "Paperclip drain on a visible thread waits for %s",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:drain-visible");
      yield* createThread(threadId, undefined, true);
      yield* send(threadId, "Root admission", "start_immediately").pipe(
        Effect.provideService(Paperclip.AuthorizedMessageThread, threadId),
      );
      const {
        runs: [run],
      } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:drain-visible:completed"),
        type: "run.updated",
        threadId,
        runId: run!.id,
        occurredAt: now,
        payload: { ...run!, status: "completed", completedAt: now },
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start", "thread-title.generate"],
        reason: "The admission is already settled in this fixture.",
      });
      const readDrain = threads.getPaperclipRunDrainState({ threadId, admittedRunId: run!.id });
      assert.isTrue((yield* readDrain).drained);
      const effectId = "effect:drain-visible";
      const workerId = "drain-visible";
      yield* outbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make("command:drain-visible"),
          threadId,
          request:
            type === "checkpoint.capture"
              ? { type, runId: run!.id, scopeId: CheckpointScopeId.make("scope:drain-visible") }
              : { type, attachmentIds: ["attachment:removed"] },
        },
      ]);
      assert.isFalse((yield* readDrain).drained);
      const claimed = yield* outbox.claimNext({ workerId }).pipe(Effect.map(Option.getOrThrow));
      assert.equal(claimed.id, effectId);
      assert.isFalse((yield* readDrain).drained);
      if (type === "attachment.cleanup") {
        assert.isTrue(yield* outbox.fail({ effectId, workerId, error: "Cleanup failed" }));
        assert.isFalse((yield* readDrain).drained);
      } else {
        assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
        assert.isTrue((yield* readDrain).drained);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Paperclip drain inspects older command items outside the history window and live family threads",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:paperclip-drain");
      assert.deepEqual(
        yield* threads.getPaperclipRunDrainState({ threadId, admittedRunId: RunId.make("absent") }),
        {
          threadExists: false,
          projectId: null,
          worktreePath: null,
          admittedRunPresent: false,
          admittedRunStatus: null,
          admittedRunQueueHeld: false,
          drained: false,
          pendingBackgroundTaskCount: 0,
          liveFamilyThreadCount: 0,
        },
      );

      yield* createThread(threadId);
      yield* send(threadId, "Start a command", "start_immediately");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:paperclip-drain:run-ended"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });

      const input = { threadId, admittedRunId: run.id };
      const readDrain = threads.getPaperclipRunDrainState(input);
      assert.deepEqual(yield* readDrain, {
        threadExists: true,
        projectId: projection.thread.projectId,
        worktreePath: null,
        admittedRunPresent: true,
        admittedRunStatus: "completed",
        admittedRunQueueHeld: false,
        drained: true,
        pendingBackgroundTaskCount: 0,
        liveFamilyThreadCount: 0,
      });
      assert.isFalse(
        (yield* threads.getPaperclipRunDrainState({
          ...input,
          admittedRunId: RunId.make("absent"),
        })).drained,
      );
      const subagent = {
        id: NodeId.make("paperclip-drain:agent-record"),
        threadId,
        runId: run.id,
        parentNodeId: run.rootNodeId!,
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerThreadId: run.providerThreadId,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Background subagent",
        title: null,
        model: null,
        result: null,
        startedAt: now,
        updatedAt: now,
      } as const;
      for (const [phase, drained] of [
        ["running", false],
        ["idle", true],
        ["pending", false],
        ["idle after delivery", true],
      ] as const) {
        yield* projections.apply({
          id: EventId.make(`event:paperclip-drain:agent:${phase}`),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...subagent,
            status: phase === "pending" ? "completed" : phase === "running" ? "running" : "idle",
            completedAt: phase === "running" ? null : now,
            ...(phase === "pending"
              ? { completionDelivery: { state: "pending", observedByRunId: null } }
              : {}),
          },
        });
        assert.equal((yield* readDrain).drained, drained, phase);
      }
      const olderCommand = {
        id: TurnItemId.make("item:paperclip-drain:running"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: (projection.turnItems.at(-1)?.ordinal ?? 0) + 1,
        type: "command_execution",
        status: "running",
        title: "Background command",
        input: "test background work",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      } as const;
      const finishedCommand = {
        ...olderCommand,
        status: "completed",
        completedAt: now,
        exitCode: 0,
      } as const;
      yield* projections.apply({
        id: EventId.make("event:paperclip-drain:older-item"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: olderCommand,
      });
      yield* projections.apply({
        id: EventId.make("event:paperclip-drain:newer-item"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...finishedCommand,
          id: TurnItemId.make("item:paperclip-drain:newer"),
          ordinal: olderCommand.ordinal + 1,
        },
      });
      const window = yield* projections.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
      assert.isFalse(window.projection.turnItems.some((item) => item.id === olderCommand.id));
      assert.include(yield* readDrain, {
        admittedRunStatus: "completed",
        pendingBackgroundTaskCount: 1,
        drained: false,
      });
      yield* projections.apply({
        id: EventId.make("event:paperclip-drain:older-item-ended"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: finishedCommand,
      });
      assert.isTrue((yield* readDrain).drained);
      yield* projections.apply({
        id: EventId.make("event:paperclip-drain:persistent-tool"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...olderCommand,
          id: TurnItemId.make("item:paperclip-drain:persistent-tool"),
          type: "dynamic_tool",
          toolName: "Persistent output",
          input: { persistent: true },
        },
      });
      assert.isTrue((yield* readDrain).drained);

      const backgroundItems = [
        {
          ...olderCommand,
          id: TurnItemId.make("item:paperclip-drain:tool"),
          type: "dynamic_tool",
          toolName: "background tool",
        },
        {
          ...olderCommand,
          id: TurnItemId.make("item:paperclip-drain:file-change"),
          type: "file_change",
          fileName: "index.ts",
        },
        {
          ...olderCommand,
          id: TurnItemId.make("item:paperclip-drain:subagent"),
          type: "subagent",
          subagentId: NodeId.make("paperclip-drain:subagent"),
          origin: "provider_native",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          childThreadId: null,
          prompt: "Background subagent",
          result: null,
        },
      ] as const;
      for (const item of backgroundItems) {
        yield* projections.apply({
          id: EventId.make(`event:live:${item.id}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: item,
        });
        const window = yield* projections.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
        assert.isFalse(window.projection.turnItems.some(({ id }) => id === item.id));
        assert.include(yield* readDrain, {
          pendingBackgroundTaskCount: item.type === "file_change" ? 0 : 1,
          drained: false,
        });
        yield* projections.apply({
          id: EventId.make(`event:finished:${item.id}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: { ...item, status: "completed", completedAt: now },
        });
        assert.isTrue((yield* readDrain).drained);
      }

      yield* watch(threadId, 42);
      assert.include(yield* readDrain, { pendingBackgroundTaskCount: 1, drained: false });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("paperclip-drain:unwatch"),
        threadId,
        ...pullRequest(42),
        watching: false,
      });
      assert.isTrue((yield* readDrain).drained);

      const childId = ThreadId.make("thread:paperclip-drain:child");
      yield* projections.apply({
        id: EventId.make("event:paperclip-drain:child-created"),
        type: "thread.created",
        threadId: childId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          id: childId,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        },
      });
      for (const target of [threadId, childId]) {
        const requestId = `paperclip-drain:operator-request:${target}`;
        const turnItemId = TurnItemId.make(`item:${requestId}`);
        const createdAt = yield* DateTime.now;
        const expiresAt = DateTime.formatIso(DateTime.add(createdAt, { seconds: 1 }));
        const record = {
          type: "operator_request.record",
          threadId: target,
          turnItemId,
        } as const;
        const request = {
          threadId: target,
          turnItemId,
          requestId,
          kind: "custom",
          privilege: "user",
          title: "Confirm the next step",
          waitPolicy: { mode: "sync" },
          status: "pending",
          createdAt: DateTime.formatIso(createdAt),
          updatedAt: DateTime.formatIso(createdAt),
          expiresAt,
        } as const;
        yield* orchestrator.dispatch({
          ...record,
          commandId: CommandId.make(`record:${requestId}`),
          request,
        });
        assert.include(yield* readDrain, {
          drained: false,
          liveFamilyThreadCount: target === childId ? 1 : 0,
          pendingBackgroundTaskCount: 0,
        });
        yield* orchestrator.dispatch({
          ...record,
          commandId: CommandId.make(`resolve:${requestId}`),
          request: {
            ...request,
            status: "submitted",
            receipt: {
              status: "submitted",
              decidedAt: DateTime.formatIso(createdAt),
              decidedVia: "external",
            },
          },
          fallbackWakePending: true,
        });
        assert.include(yield* readDrain, {
          drained: false,
          liveFamilyThreadCount: target === childId ? 1 : 0,
        });
        const [decided] = yield* projections.listOperatorRequests({
          turnItemId,
          includeTerminal: true,
        });
        yield* orchestrator.dispatch({
          ...record,
          commandId: CommandId.make(`suppress-wake:${requestId}`),
          request: decided!.request,
          wakeOnly: true,
        });
        assert.include(yield* readDrain, { drained: true, liveFamilyThreadCount: 0 });

        const expiringId = TurnItemId.make(`item:${requestId}:expiring`);
        yield* orchestrator.dispatch({
          ...record,
          turnItemId: expiringId,
          commandId: CommandId.make(`expire:${requestId}`),
          request: { ...request, turnItemId: expiringId, requestId: `${requestId}:expiring` },
        });
        assert.isFalse((yield* readDrain).drained);
        yield* TestClock.adjust("1 second");
        assert.include(yield* readDrain, { drained: true, liveFamilyThreadCount: 0 });
      }
      yield* send(childId, "Child remains active", "start_immediately");
      assert.include(yield* readDrain, {
        pendingBackgroundTaskCount: 0,
        liveFamilyThreadCount: 1,
        drained: false,
      });
      yield* send(childId, "Child queue to hold", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("hold:child-queue"),
        threadId: childId,
      });
      assert.deepEqual((yield* threadState(childId)).runs, ["interrupted", "queued:held"]);
      assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });

      const child = yield* orchestrator.getThreadProjection(childId);
      const heldRun = child.runs[1]!;
      yield* projections.apply({
        id: EventId.make("event:paperclip-drain:held-cancelled"),
        type: "run.updated",
        threadId: childId,
        runId: heldRun.id,
        occurredAt: now,
        payload: { ...heldRun, status: "cancelled", completedAt: now },
      });
      assert.include(yield* readDrain, { liveFamilyThreadCount: 1, drained: false });
      yield* outbox.cancelUnsettled({
        threadId: childId,
        effectTypes: ["checkpoint.capture"],
        reason: "Settle the stopped child's checkpoint before testing later family work.",
      });
      assert.isTrue((yield* readDrain).drained);

      for (const owner of [run, child.runs[0]!]) {
        const ownerProjection = owner.threadId === threadId ? projection : child;
        const userItem = ownerProjection.turnItems.find(
          (item) => item.type === "user_message" && item.runId === owner.id,
        );
        if (userItem?.type !== "user_message") throw new Error("Missing test user message");
        const unread = {
          ...userItem,
          id: TurnItemId.make(`item:unread:${owner.id}`),
          ordinal: (ownerProjection.turnItems.at(-1)?.ordinal ?? 0) + 10,
          inputIntent: owner.threadId === threadId ? "steer" : "promoted_queued_to_steer",
          status: "pending",
          completedAt: null,
        } as const;
        yield* projections.apply({
          id: EventId.make(`event:unread:${owner.id}`),
          type: "turn-item.updated",
          threadId: owner.threadId,
          occurredAt: now,
          payload: unread,
        });
        assert.include(yield* readDrain, {
          liveFamilyThreadCount: owner.threadId === threadId ? 0 : 1,
          drained: false,
        });
        yield* projections.apply({
          id: EventId.make(`event:dropped:${owner.id}`),
          type: "turn-item.updated",
          threadId: owner.threadId,
          occurredAt: now,
          payload: { ...unread, status: "cancelled", completedAt: now },
        });
        assert.isTrue((yield* readDrain).drained);
      }

      for (const owner of [run, child.runs[0]!]) {
        const delegatedCompletion = {
          disposition: "open",
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: MessageId.make("pending-child-wake"),
            taskIds: [NodeId.make("finished-task")],
          },
        } as const;
        const payload = {
          ...owner,
          status: "completed",
          completedAt: now,
          delegatedCompletion,
        } as const;
        yield* projections.apply({
          id: EventId.make(`event:reserve:${owner.id}`),
          type: "run.updated",
          threadId: owner.threadId,
          runId: owner.id,
          occurredAt: now,
          payload,
        });
        assert.include(yield* readDrain, {
          liveFamilyThreadCount: owner.threadId === threadId ? 0 : 1,
          drained: false,
        });
        yield* projections.apply({
          id: EventId.make(`event:resolve:${owner.id}`),
          type: "run.updated",
          threadId: owner.threadId,
          runId: owner.id,
          occurredAt: now,
          payload: { ...payload, delegatedCompletion: { ...delegatedCompletion, delivery: null } },
        });
        assert.isTrue((yield* readDrain).drained);
      }

      const sql = yield* SqlClient.SqlClient;
      for (const owner of [run, child.runs[0]!]) {
        const retry = {
          ...owner,
          id: RunId.make(`run:retryable:${owner.id}`),
          ordinal: owner.ordinal + 2,
          status: "failed",
          completedAt: now,
          restartContinuationOfRunId: owner.id,
        } as const;
        const failure = {
          ...finishedCommand,
          id: TurnItemId.make(`item:startup-error:${retry.id}`),
          threadId: owner.threadId,
          runId: retry.id,
          nodeId: retry.rootNodeId,
          providerThreadId: retry.providerThreadId,
          type: "error",
          status: "failed",
          failure: {
            class: "permission_error",
            message: "Failed to start",
            code: null,
            retryable: null,
          },
        } as const;
        yield* projections.apply({
          id: EventId.make(`event:permanent-error:${retry.id}`),
          type: "turn-item.updated",
          threadId: owner.threadId,
          occurredAt: now,
          payload: failure,
        });
        yield* projections.apply({
          id: EventId.make(`event:failed:${retry.id}`),
          type: "run.updated",
          threadId: owner.threadId,
          runId: retry.id,
          occurredAt: now,
          payload: retry,
        });
        assert.isTrue((yield* readDrain).drained);
        yield* projections.apply({
          id: EventId.make(`event:transient-error:${retry.id}`),
          type: "turn-item.updated",
          threadId: owner.threadId,
          occurredAt: now,
          payload: { ...failure, failure: { ...failure.failure, class: "transport_error" } },
        });
        const live = { liveFamilyThreadCount: owner.threadId === threadId ? 0 : 1, drained: false };
        assert.include(yield* readDrain, live);

        const effectId = `effect:restart-continuation:${retry.id}`;
        yield* outbox.enqueue([
          {
            id: effectId,
            commandId: CommandId.make(`command:restart-continuation-retry:${retry.id}`),
            threadId: owner.threadId,
            request: { type: "provider-runtime.continue", sourceRunId: retry.id },
          },
        ]);
        assert.include(yield* readDrain, live);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'running' WHERE effect_id = ${effectId}`;
        assert.include(yield* readDrain, live);
        yield* outbox.cancelUnsettled({
          threadId: owner.threadId,
          effectTypes: ["provider-runtime.continue"],
          reason: "Test cancel",
        });
        assert.isTrue((yield* readDrain).drained);
      }
      yield* TestClock.adjust("8 days");
      yield* outbox.pruneSettled;
      assert.isTrue((yield* readDrain).drained);

      // Old completed payloads are outside the drain read, even when they cannot be decoded.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
        WHERE turn_item_id = ${finishedCommand.id}`;
      assert.isTrue((yield* readDrain).drained);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["idle", "thread.stop"],
  ["idle", "run.interrupt"],
  ["idle", "subagent.stop"],
  ["running", "subagent.stop"],
  ["bound", "subagent.stop"],
  ["correlated", "subagent.stop"],
  ["archived", "thread.stop"],
  ["missing", "thread.stop"],
  ["running", "thread.stop"],
  ["queued", "thread.stop"],
  ["waiting", "thread.stop"],
  ["correlated", "thread.stop"],
  ["provider-active", "thread.stop"],
  ["roster", "thread.stop"],
  ["background", "thread.stop"],
  ["question", "thread.stop"],
  ["restart", "thread.stop"],
] as const)(
  "Stop clears an orphaned follow-up when its child is finished; its own Stop does unless a run is bound (%s via %s)",
  ([childState, type]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:orphan-parent:${childState}`);
      yield* createWatchingThread(parentThreadId, 1);
      const now = yield* DateTime.now;
      let earlierRunId: RunId | undefined;
      if (childState === "idle" && type === "thread.stop") {
        yield* send(parentThreadId, "earlier admission", "start_immediately");
        const earlier = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        earlierRunId = earlier.id;
        yield* projections.apply({
          id: EventId.make("event:orphan:earlier-completed"),
          type: "run.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...earlier, status: "completed", startedAt: now, completedAt: now },
        });
      }
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original task");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const original = parent.subagents[0]!;
      const originalItem = parent.turnItems.find((item) => item.type === "subagent")!;
      const originalNode = parent.nodes.find((node) => node.id === original.id)!;
      const taskId = NodeId.make(`node:orphan-followup:${childState}`);
      const itemId = TurnItemId.make(`item:orphan-followup:${childState}`);
      const followupChildThreadId =
        childState === "missing" ? ThreadId.make("thread:missing-child") : childThreadId;
      let sequence = 0;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:orphan:${childState}:${sequence++}`),
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          status: "completed",
          result: "Original result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* apply({
        type: "context-transfer.created",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...child.contextTransfers[0]!,
          id: ContextTransferId.make(`transfer:original-result:${childState}`),
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { threadId: childThreadId, runId: child.runs[0]!.id },
          targetRunId: parent.runs.at(-1)!.id,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalItem, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          id: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
          result: null,
          completedAt: null,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, id: taskId, status: "running" },
      });
      assert.equal(originalItem.type, "subagent");
      if (originalItem.type !== "subagent") return;
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...originalItem,
          id: itemId,
          nodeId: taskId,
          subagentId: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
        },
      });
      const runAtStart = child.runs[0]!;
      const childRunStatus =
        childState === "running" || childState === "queued" || childState === "waiting"
          ? childState
          : childState === "bound"
            ? "running"
            : "completed";
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: { ...runAtStart, status: "running", delegatedTaskId: taskId },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        taskId,
      );
      // A terminal write based on the attempt's start snapshot loses a later steer binding.
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: {
          ...runAtStart,
          status: childRunStatus,
          completedAt: childRunStatus === "completed" ? now : null,
          ...(childState === "correlated" || childState === "bound"
            ? { delegatedTaskId: taskId }
            : {}),
        },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        childState === "correlated" || childState === "bound" ? taskId : undefined,
      );
      if (childState === "provider-active" || childState === "roster") {
        yield* apply({
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            status: childState === "provider-active" ? "active" : "idle",
            pendingBackgroundTasks:
              childState === "roster" ? [{ taskId: "background-task", kind: "command" }] : [],
          },
        });
      }
      if (childState === "background") {
        yield* apply({
          type: "turn-item.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...originalItem,
            id: TurnItemId.make("item:child-background"),
            threadId: childThreadId,
            runId: runAtStart.id,
            nodeId: runAtStart.rootNodeId,
            type: "command_execution",
            status: "running",
            input: "test background work",
          },
        });
      }
      if (childState === "question") {
        yield* apply({
          type: "runtime-request.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:child-question"),
            nodeId: runAtStart.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      if (childState === "restart") {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.enqueue([
          {
            id: `effect:restart-continuation:${runAtStart.id}`,
            commandId: CommandId.make("command:child-restart"),
            threadId: childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: runAtStart.id },
          },
        ]);
      }
      yield* apply({
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parent.runs[0]!, status: "completed", completedAt: now },
      });
      if (type === "run.interrupt") {
        const run = parent.runs[0]!;
        yield* apply({
          type: "provider-turn.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:orphan-parent"),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* apply({
          type: "run-attempt.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parent.attempts[0]!, status: "completed", completedAt: now },
        });
        yield* apply({
          type: "node.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.nodes.find((node) => node.id === run.rootNodeId)!,
            status: "completed",
            completedAt: now,
          },
        });
      }
      if (childState === "archived") {
        yield* apply({
          type: "thread.archived",
          threadId: childThreadId,
          occurredAt: now,
          payload: { ...child.thread, archivedAt: now },
        });
      }
      const childBeforeStop = yield* orchestrator.getThreadProjection(childThreadId);
      if (earlierRunId !== undefined) {
        const owner = parent.runs.at(-1)!;
        yield* apply({
          type: "run.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...owner, status: "completed", startedAt: now, completedAt: now },
        });
      }
      assert.lengthOf(
        ((yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []).filter(
          (task) => task.kind === "subagent",
        ),
        1,
      );
      if (earlierRunId !== undefined) {
        const before = yield* orchestrator.getThreadProjection(parentThreadId);
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-orphan:earlier-admission"),
          threadId: parentThreadId,
          expectedRunId: earlierRunId,
        });
        const guarded = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.deepEqual(guarded.subagents, before.subagents);
        assert.deepEqual(
          guarded.nodes.find((node) => node.id === taskId),
          before.nodes.find((node) => node.id === taskId),
        );
        assert.deepEqual(
          guarded.turnItems.find((item) => item.id === itemId),
          before.turnItems.find((item) => item.id === itemId),
        );
      }
      const stop = {
        commandId: CommandId.make(`stop-orphan:${childState}`),
        threadId: parentThreadId,
      };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: parent.runs.at(-1)!.id, holdQueue: true }
          : type === "subagent.stop"
            ? { ...stop, type, runId: original.runId!, subagentId: taskId }
            : { ...stop, type },
      );
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      // The Lineage stop of one subagent leaves the parent's watches alone.
      assert.lengthOf(
        (after.thread.pullRequests ?? []).filter((link) => link.watch !== undefined),
        type === "subagent.stop" ? 1 : 0,
      );
      // A task with a bound run, live or ended, keeps its settlement path.
      const expected =
        childState === "bound" || childState === "correlated"
          ? "running"
          : type === "subagent.stop" || childState === "idle" || childState === "archived"
            ? "cancelled"
            : "running";
      assert.equal(after.subagents.find((task) => task.id === taskId)?.status, expected);
      assert.equal(after.nodes.find((node) => node.id === taskId)?.status, expected);
      assert.equal(after.turnItems.find((item) => item.id === itemId)?.status, expected);
      assert.equal(
        after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        type === "subagent.stop" && expected === "running" ? undefined : "disposed",
      );
      assert.equal(
        after.subagents.find((task) => task.id === original.id)?.result,
        "Original result",
      );
      assert.deepEqual(yield* orchestrator.getThreadProjection(childThreadId), childBeforeStop);
      if (expected === "cancelled") {
        assert.lengthOf(
          (
            (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []
          ).filter((task) => task.kind === "subagent"),
          0,
        );
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-orphan-again:${childState}`),
          threadId: parentThreadId,
        });
        const repeated = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(repeated.subagents.find((task) => task.id === taskId)?.status, "cancelled");
        assert.deepEqual(repeated.messages, after.messages);
        assert.deepEqual(repeated.contextTransfers, after.contextTransfers);
        if (type === "subagent.stop") {
          // A client that missed the cancel, such as one resumed from an older cache, still
          // shows the task as running. Its Stop gets the ended task back.
          const eventStore = yield* EventStore.EventStoreV2;
          const afterSequence = yield* eventStore.latestSequence({ threadId: parentThreadId });
          yield* orchestrator.dispatch({
            ...stop,
            commandId: CommandId.make(`stop-orphan-stale-client:${childState}`),
            type,
            runId: original.runId!,
            subagentId: taskId,
          });
          const resent = yield* eventStore
            .read({ threadId: parentThreadId, afterSequence })
            .pipe(Stream.runCollect);
          assert.deepEqual(
            resent.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
            ["cancelled"],
          );
        }
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop still stops the thread when a delegated child cannot be read", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:unreadable-child-parent");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "unreadable child");
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = '{"obsolete":true}'
      WHERE thread_id = ${childThreadId}
    `;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop:unreadable-child"),
      threadId: parentThreadId,
      runId: (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!.id,
      holdQueue: true,
    });
    assert.deepEqual(yield* threadState(parentThreadId), { runs: ["interrupted"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "run-scoped Stop reaches a delegate started by the original child's completion wake",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:stop-wake-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original child", "coordinator");
      yield* delegate(childThreadId, "whose completion wakes the child");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const original = child.runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:original-child-completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: original.id,
        occurredAt: now,
        payload: { ...original, status: "completed", completedAt: now },
      });
      yield* send(childThreadId, "completion wake", "start_immediately");
      const waking = yield* orchestrator.getThreadProjection(childThreadId);
      const wake = waking.runs.at(-1)!;
      const message = waking.messages.find((candidate) => candidate.id === wake.userMessageId)!;
      yield* projections.apply({
        id: EventId.make("event:wake-lineage"),
        type: "message.updated",
        threadId: childThreadId,
        runId: wake.id,
        occurredAt: now,
        payload: {
          ...message,
          delegatedCompletion: {
            parentRunId: original.id,
            generation: 1,
            taskIds: [child.subagents[0]!.id],
          },
        },
      });
      const nested = yield* delegate(childThreadId, "started by the wake");
      yield* threads.stopDelegatedTasks({
        threadId: parentThreadId,
        runId: parentRun.id,
        commandId: CommandId.make("stop:parent-wake-tree"),
      });
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["completed", "interrupted"]);
      assert.deepEqual((yield* threadState(nested)).runs, ["interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "%s Stop ends watches, holds queues, and stops the delegated tasks under the thread",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child task", "coordinator");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(childThreadId, 2))));
      const grandchildThreadId = yield* delegate(childThreadId, "grandchild task");
      yield* send(childThreadId, "child follow-up", "queue_after_active");

      const now = yield* DateTime.now;
      const firstRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:stop-parent:first-run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: firstRun.id,
        occurredAt: now,
        payload: { ...firstRun, status: "completed", completedAt: now },
      });
      yield* send(parentThreadId, "second", "start_immediately");
      const secondRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;

      const stopCommandId = CommandId.make("stop-parent");
      yield* orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId: stopCommandId, threadId: parentThreadId }
          : {
              type,
              commandId: stopCommandId,
              threadId: parentThreadId,
              runId: secondRun.id,
              holdQueue: true,
            },
      );

      assert.deepEqual(yield* threadState(parentThreadId), {
        runs: ["completed", "interrupted"],
        watched: [],
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents[0]?.completionDelivery?.state, "disposed");
      const effects = yield* sql<{ readonly effect_type: string }>`
      SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${stopCommandId}
    `;
      assert.include(
        effects.map((row) => row.effect_type),
        "delegated-tasks.stop",
      );

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual(yield* threadState(childThreadId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
      assert.deepEqual((yield* threadState(grandchildThreadId)).runs, ["interrupted"]);

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted", "queued:held"]);
      // The walk stops each level itself, so the child stops it sends queue no walk of their own.
      const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
      assert.deepEqual(
        walks.map((row) => row.command_id),
        [stopCommandId],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "stopDelegatedTasks skips idle completed children while still stopping active follow-ups and grandchildren",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-skip-idle-parent");
      yield* createWatchingThread(parentThreadId, 30);
      yield* send(parentThreadId, "parent", "start_immediately");
      const idleChildId = yield* delegate(parentThreadId, "idle completed child");
      const intermediateChildId = yield* delegate(
        parentThreadId,
        "completed child with active grandchild",
        "coordinator",
      );
      const activeGrandchildId = yield* delegate(intermediateChildId, "running grandchild");
      const followupChildId = yield* delegate(parentThreadId, "completed child with follow-up");

      const now = yield* DateTime.now;
      const completeThreadRun = (threadId: ThreadId, eventPrefix: string) =>
        Effect.gen(function* () {
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* projections.apply({
            id: EventId.make(`event:${eventPrefix}:run-completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          });
        });

      yield* completeThreadRun(idleChildId, "stop-skip-idle:leaf");
      yield* completeThreadRun(intermediateChildId, "stop-skip-idle:intermediate");
      yield* completeThreadRun(followupChildId, "stop-skip-idle:followup");

      const parentSubagents = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      for (const task of parentSubagents) {
        yield* projections.apply({
          id: EventId.make(`event:stop-skip-idle:task:${task.id}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: task.runId!,
          nodeId: task.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "done",
            completedAt: now,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          },
        });
      }

      // Mark the intermediate child's task for its grandchild completed too, while leaving the
      // grandchild's own run active, so recursion must still inspect descendants.
      const intermediateBefore = yield* orchestrator.getThreadProjection(intermediateChildId);
      const intermediateTask = intermediateBefore.subagents[0]!;
      const intermediateTaskItem = intermediateBefore.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === intermediateTask.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task"),
        type: "subagent.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...intermediateTask,
          status: "completed",
          result: "done",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task-item"),
        type: "turn-item.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: { ...intermediateTaskItem, status: "completed", completedAt: now, updatedAt: now },
      });

      // Start a new follow-up turn directly on the third child after its original task completed.
      yield* send(followupChildId, "follow-up work", "start_immediately");

      yield* threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-skip-idle"),
      });

      const idleProjection = yield* orchestrator.getThreadProjection(idleChildId);
      assert.isEmpty(
        idleProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.isFalse((yield* projections.getThreadShell(idleChildId))?.latestRunStopRequested);

      const intermediateProjection = yield* orchestrator.getThreadProjection(intermediateChildId);
      assert.isEmpty(
        intermediateProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.deepEqual((yield* threadState(activeGrandchildId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(followupChildId)).runs, ["completed", "interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s cancels buffered wakes and preserves durable queued messages",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:stop-buffered:${type}`);
      yield* createWatchingThread(threadId, 5);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "user follow-up", "queue_after_active");
      for (const creationSource of ["provider", "server"] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`notification:${type}:${creationSource}`),
          threadId,
          messageId: MessageId.make(`notification:${type}:${creationSource}`),
          text: "Background activity updated",
          attachments: [],
          createdBy: "agent",
          creationSource,
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const buffered = before.runs.find((run) =>
        before.messages.some(
          (message) => message.id === run.userMessageId && message.creationSource === "provider",
        ),
      )!;
      const stop = { commandId: CommandId.make(`stop:${type}`), threadId };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: before.runs[0]!.id, holdQueue: true }
          : { ...stop, type },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs.find((run) => run.id === buffered.id)?.status, "cancelled");
      assert.equal(
        stopped.attempts.find((attempt) => attempt.runId === buffered.id)?.status,
        "cancelled",
      );
      assert.equal(
        stopped.nodes.find((node) => node.id === buffered.rootNodeId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        stopped.runs.filter((run) => run.status === "queued").map((run) => run.queueHeld),
        [true, true],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message the user sends after Stop releases the held queue; an agent's does not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-release");
    const agentSend = (text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`agent-send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued before the stop", "queue_after_active");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-release"),
      threadId,
    });
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted", "queued:held"]);

    // An agent's message starts on the idle thread, but the hold is the user's.
    yield* agentSend("agent nudge");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "starting",
    ]);
    const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-release:nudge-completed"),
      type: "run.updated",
      threadId,
      runId: nudge.id,
      occurredAt: now,
      payload: { ...nudge, status: "completed", completedAt: now },
    });

    // A scheduled task the user created is not the user coming back.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("scheduled-send"),
      threadId,
      messageId: MessageId.make(`message:${threadId}:scheduled`),
      text: "Nightly check",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
    });
    const scheduled = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "starting",
    ]);
    yield* projections.apply({
      id: EventId.make("event:stop-release:scheduled-completed"),
      type: "run.updated",
      threadId,
      runId: scheduled.id,
      occurredAt: now,
      payload: { ...scheduled, status: "completed", completedAt: now },
    });

    // The user is back: the held message follows their run, and a wake that
    // queues behind it is not held by the old Stop.
    yield* send(threadId, "back", "start_immediately");
    yield* agentSend("task finished");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an agent's auto send queues behind a run that is still stopping instead of steering it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:stop-mcp-send");
      yield* createWatchingThread(threadId, 6);
      yield* send(threadId, "active", "start_immediately");
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerSessionId = ProviderSessionId.make("session:stop-mcp-send");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:session"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: { ...initial.providerThreads[0]!, providerSessionId },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:running"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:stop-mcp-send"),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* send(threadId, "queued before the stop", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-mcp-send"),
        threadId,
      });
      assert.deepEqual((yield* threadState(threadId)).runs, ["running", "queued:held"]);

      const result = yield* threads.sendToThread({
        projectId: ProjectId.make("project:thread-stop"),
        commandId: CommandId.make("command:stop-mcp-send"),
        threadId,
        messageId: MessageId.make("message:stop-mcp-send"),
        text: "Follow up after Stop",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(result.delivery, "queued");
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "running",
        "queued:held",
        "queued:held",
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "a completed watch records whether it ended through Stop (%s)",
  (stopped) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:watch-completion:${stopped}`);
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "watch", "start_immediately");
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const completedRun = {
        ...run,
        providerThreadId: run.providerThreadId ?? ProviderThreadId.make("provider-thread:watch"),
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:watch-completed"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: completedRun,
      });
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);

      yield* orchestrator.dispatch(
        stopped
          ? { type: "thread.stop", commandId: CommandId.make("stop-watch"), threadId }
          : {
              type: "thread.pull-request.watch",
              commandId: CommandId.make("finish-watch"),
              threadId,
              ...pullRequest(7),
              watching: false,
            },
      );
      const shell = yield* projections.getThreadShell(threadId);
      const snapshot = (yield* projections.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const memoryShell = ProjectionStore.threadShellFromProjection(
        yield* orchestrator.getThreadProjection(threadId),
      );
      for (const result of [shell, snapshot, memoryShell]) {
        assert.equal(result?.status, "completed");
        assert.isEmpty(result?.pendingBackgroundTasks ?? []);
        assert.equal(result?.latestRunStopRequested, stopped);
      }

      yield* send(threadId, "next", "start_immediately");
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a run Stop reached cannot delegate or start a watch, even after it ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-barrier");
    yield* createWatchingThread(threadId, 4);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = { ...(yield* orchestrator.getThreadProjection(threadId)).runs[0]!, startedAt: now };
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running" },
    });
    yield* send(threadId, "queued", "queue_after_active");
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-queued"),
      threadId,
      runId: queued.id,
    });
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupt-request"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:stop-barrier:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId: run.providerThreadId!,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stop",
      },
    });

    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegate(threadId, "late task"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));

    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupted"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "interrupted", completedAt: now },
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["interrupted", "cancelled"],
      watched: [4],
    });

    for (const watching of [false, true]) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`manual-watch:${watching}`),
        threadId,
        ...pullRequest(4),
        watching,
      });
    }
    assert.deepEqual((yield* threadState(threadId)).watched, [4]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop keeps a restart continuation of the stopped run from starting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:stop-restart");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-restart:cancelled"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "cancelled", startedAt: null, completedAt: now },
    });
    const at = DateTime.formatIso(now);
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:restart-continuation:${run.id}`}, 'command:restart', ${threadId},
        'provider-runtime.continue',
        ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: run.id })},
        'pending', 0, ${at}, ${at}, ${at}
      )
    `;

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-restart"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("restart-continuation"),
      threadId,
      messageId: MessageId.make("message:restart-continuation"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: run.id,
    });
    assert.deepEqual(yield* threadState(threadId), { runs: ["cancelled"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { ending: "interrupted", question: "resolved" },
  { ending: "completed", question: "pending" },
] as const)(
  "a $ending delegated task leaves its async question $question",
  ({ ending, question }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:stop-question-parent:${ending}`);
      yield* createWatchingThread(parentThreadId, 20);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, `question task ${ending}`);
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).nodes.find(
          (node) => node.id === childRun.rootNodeId,
        )?.runId,
        childRun.id,
      );
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-question:request"),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stop-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const request = Effect.map(
        orchestrator.getThreadProjection(childThreadId),
        (projection) => projection.runtimeRequests[0],
      );

      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, "pending");
      if (ending === "interrupted") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-question-child"),
          threadId: childThreadId,
        });
      } else {
        yield* projections.apply({
          id: EventId.make(`event:stop-question:${ending}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: ending, startedAt: now, completedAt: now },
        });
      }
      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, question);
      assert.equal((yield* request)?.decision, question === "resolved" ? "cancel" : undefined);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop marks a turn it cannot interrupt so a late agent watch is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-lost-session");
    yield* createWatchingThread(threadId, 11);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:stop-lost-session"),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lost-session"),
      threadId,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 12))));
    assert.deepEqual(yield* threadState(threadId), { runs: ["running"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["missing session", CLAUDE_PROVIDER],
  ["completed", CLAUDE_PROVIDER],
  ["failed", CLAUDE_PROVIDER],
  ["cancelled", CLAUDE_PROVIDER],
  ["cancelled", ProviderDriverKind.make("ohmypi")],
] as const)(
  "a native child Stop only settles a confirmed %s outcome and preserves its owner and sibling (%s)",
  ([providerState, driver]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:native-child-stop");
      yield* createWatchingThread(threadId, 20);
      yield* send(threadId, "owner", "start_immediately");
      yield* delegate(threadId, "native-child-fixture");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const now = yield* DateTime.now;
      const ownerInstance = ProviderInstanceId.make(driver);
      const nativeTaskId = `${driver}-selected`;
      const subagent = {
        ...before.subagents[0]!,
        origin: "provider_native" as const,
        driver,
        providerInstanceId: ownerInstance,
        nativeTaskRef: { driver, nativeId: nativeTaskId, strength: "strong" as const },
        status: "running" as const,
        startedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:agent"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: now,
        payload: subagent,
      });
      const sibling = {
        ...subagent,
        id: NodeId.make("node:native-stop-sibling"),
        childThreadId: null,
        nativeTaskRef: { ...subagent.nativeTaskRef, nativeId: `${driver}-sibling` },
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:sibling"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: sibling.id,
        occurredAt: now,
        payload: sibling,
      });
      const item = before.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === subagent.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "running", completedAt: null },
      });
      const childRoot = {
        ...before.nodes.find((node) => node.id === run.rootNodeId)!,
        id: NodeId.make("node:native-stop-child-root"),
        threadId: subagent.childThreadId!,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-root"),
        type: "node.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: childRoot,
      });
      const childTurnId = ProviderTurnId.make("turn:native-stop-child");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-turn"),
        type: "provider-turn.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: {
          id: childTurnId,
          providerThreadId: ProviderThreadId.make("provider-thread:native-stop-child"),
          nodeId: childRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const providerThread = before.providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          driver,
          providerInstanceId: ownerInstance,
          providerSessionId: ProviderSessionId.make("session:native-child-stop"),
        },
      });
      const providerTurnId = ProviderTurnId.make("turn:native-child-stop");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:owner-completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* send(threadId, "queued", "queue_after_active");
      const stateBefore = yield* threadState(threadId);
      const eventStore = yield* EventStore.EventStoreV2;
      const afterSequence = yield* eventStore.latestSequence({ threadId });
      const confirmedStatus =
        providerState === "completed" || providerState === "failed" || providerState === "cancelled"
          ? providerState
          : null;
      const confirmedOutcome =
        confirmedStatus === null
          ? undefined
          : { status: confirmedStatus, completedAt: now, result: "Actual provider outcome" };
      const commandId = CommandId.make("stop-native-child");
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId,
        threadId,
        runId: run.id,
        subagentId: subagent.id,
      });
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      const effects = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
    `;
      assert.equal(effects.length, 1);
      const effect = {
        type: "provider-turn.interrupt",
        providerSessionId: ProviderSessionId.make("session:native-child-stop"),
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, nativeTaskId },
      };
      assert.deepEqual(JSON.parse(effects[0]!.payload_json), effect);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents[0]?.status,
        "running",
      );
      const unrelated = yield* Effect.exit(
        orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("stop-unknown-child"),
          threadId,
          runId: run.id,
          subagentId: NodeId.make("unknown-child"),
        }),
      );
      assert.isTrue(Exit.isFailure(unrelated));
      yield* TestClock.adjust("1 second");
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id != ${commandId}`;
      if (providerState === "missing session") {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
      } else {
        const stopped: string[] = [];
        const runtime: Pick<
          ProviderAdapter.ProviderAdapterV2SessionRuntime,
          "stopSubagent" | "interruptTurn"
        > = {
          stopSubagent: ({ nativeTaskId }) =>
            Effect.sync(() => {
              stopped.push(nativeTaskId);
              return confirmedOutcome;
            }),
          interruptTurn: () => Effect.die("Stop must not interrupt the parent"),
        };
        const outcome =
          driver === CLAUDE_PROVIDER
            ? confirmedOutcome
            : yield* Effect.gen(function* () {
                const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
                return yield* control.interrupt({ ...effect, threadId });
              }).pipe(
                Effect.provide(
                  ProviderTurnControlService.layer.pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
                        Layer.mock(EventSink.EventSinkV2)({}),
                        Layer.mock(McpAppModelContext.McpAppModelContext)({}),
                        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                          get: (sessionId) =>
                            Effect.succeed(
                              sessionId === effect.providerSessionId
                                ? Option.some(
                                    runtime as ProviderAdapter.ProviderAdapterV2SessionRuntime,
                                  )
                                : Option.none(),
                            ),
                        }),
                      ),
                    ),
                    Layer.fresh,
                  ),
                ),
              );
        if (driver !== CLAUDE_PROVIDER) assert.deepEqual(stopped, [nativeTaskId]);
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("repair-native-child"),
          threadId,
          providerThreadId: providerThread.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome: outcome! },
        });
      }
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const cancelled = settled.subagents.find((task) => task.id === subagent.id)!;
      if (confirmedOutcome === undefined) {
        const events = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
        assert.isFalse(
          events.some(
            ({ event }) =>
              (event.type === "subagent.updated" ||
                event.type === "node.updated" ||
                event.type === "turn-item.updated") &&
              ["completed", "failed", "cancelled", "interrupted"].includes(event.payload.status),
          ),
        );
        assert.equal(cancelled.status, "running");
        assert.equal(
          (yield* orchestrator.getThreadProjection(childRoot.threadId)).nodes.find(
            (node) => node.id === childRoot.id,
          )?.status,
          "running",
        );
        assert.deepEqual(yield* threadState(threadId), stateBefore);
        return;
      }

      const repaired = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
      const terminal = repaired.flatMap(({ event }) =>
        (event.type === "subagent.updated" ||
          event.type === "node.updated" ||
          event.type === "turn-item.updated") &&
        event.payload.status === confirmedStatus
          ? [event]
          : [],
      );
      assert.deepEqual(terminal.map((event) => event.type).sort(), [
        "node.updated",
        "subagent.updated",
        "turn-item.updated",
      ]);
      for (const event of terminal) {
        assert.equal(event.nodeId, subagent.id);
        assert.equal(
          DateTime.toEpochMillis(event.payload.completedAt!),
          DateTime.toEpochMillis(confirmedOutcome!.completedAt),
        );
        if (event.type === "subagent.updated" || event.type === "turn-item.updated") {
          assert.isDefined(event.payload.updatedAt);
        }
      }

      assert.equal(cancelled.status, confirmedStatus);
      assert.isNotNull(cancelled.completedAt);
      assert.equal(
        DateTime.toEpochMillis(cancelled.completedAt!),
        DateTime.toEpochMillis(confirmedOutcome!.completedAt),
      );
      assert.equal(cancelled.result, confirmedOutcome!.result);
      assert.equal(
        settled.turnItems.find((candidate) => candidate.id === item.id)?.status,
        confirmedStatus,
      );
      const child = yield* orchestrator.getThreadProjection(childRoot.threadId);
      assert.equal(child.nodes.find((node) => node.id === childRoot.id)?.status, confirmedStatus);
      assert.equal(
        child.providerTurns.find((turn) => turn.id === childTurnId)?.status,
        confirmedStatus,
      );
      assert.isNotNull(child.nodes.find((node) => node.id === childRoot.id)?.completedAt);
      assert.equal(settled.subagents.find((task) => task.id === sibling.id)?.status, "running");
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      yield* TestClock.adjust("1 second");
      const resumedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:resume"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: resumedAt,
        payload: { ...cancelled, status: "running", startedAt: resumedAt, completedAt: null },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("old-stop-after-resume"),
        threadId,
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === subagent.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an unanswered Stop is flagged until Force stop ends the run with its own reason", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:force-stop");
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const started = yield* orchestrator.getThreadProjection(threadId);
    const run = started.runs[0]!;
    const providerThreadId = run.providerThreadId!;
    const providerTurnId = ProviderTurnId.make("provider-turn:force-stop");
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:force-stop:${event.type}`),
        threadId,
      } as OrchestrationV2DomainEvent);
    const attempt = started.attempts[0]!;
    const attemptId = attempt.id;
    yield* apply({
      type: "run.updated",
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now, activeAttemptId: attemptId },
    });
    yield* apply({
      type: "run-attempt.updated",
      occurredAt: now,
      payload: { ...attempt, status: "running", startedAt: now },
    });
    yield* apply({
      type: "provider-turn.updated",
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: run.rootNodeId!,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* apply({
      type: "turn-item.updated",
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:force-stop:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stopped by user",
      },
    });
    const target = { threadId, providerThreadId, providerTurnId };
    const request = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
      projection.turnItems.find((item) => item.type === "run_interrupt_request"),
    );

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:unresponsive"),
    });
    const flagged = yield* request;
    assert.isTrue(
      flagged?.type === "run_interrupt_request" && flagged.unresponsiveAt !== undefined,
    );
    assert.deepEqual((yield* threadState(threadId)).runs, ["running"]);

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.background-work.settle",
      commandId: CommandId.make("force-stop:settle"),
      reason: "Force stopped by user",
    });
    const settled = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      settled.runs.map((candidate) => candidate.status),
      ["interrupted"],
    );
    const result = settled.turnItems.find((item) => item.type === "run_interrupt_result");
    assert.equal(
      result?.type === "run_interrupt_result" ? result.message : undefined,
      "Force stopped by user",
    );

    // A provider confirming late changes nothing once the run has ended.
    const late = yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:late-unresponsive"),
    });
    assert.lengthOf(late.storedEvents, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["Stop", "Force stop", "Guarded Stop"] as const)(
  "%s reaches a completed provider turn still owned by the stopped run",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stop-completed-turn");
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "go", "start_immediately");
      const now = yield* DateTime.now;
      const started = yield* orchestrator.getThreadProjection(threadId);
      const run = started.runs[0]!;
      const attempt = started.attempts[0]!;
      const providerThreadId = run.providerThreadId!;
      const providerTurnId = ProviderTurnId.make("provider-turn:stop-completed-turn");
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:stop-completed-turn:${event.type}`),
          threadId,
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "run.updated",
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now, activeAttemptId: attempt.id },
      });
      yield* apply({
        type: "run-attempt.updated",
        occurredAt: now,
        payload: { ...attempt, status: "completed", startedAt: now, completedAt: now },
      });
      yield* apply({
        type: "provider-turn.updated",
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: run.rootNodeId!,
          runAttemptId: attempt.id,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      // The provider session was already released.
      yield* apply({
        type: "provider-thread.updated",
        occurredAt: now,
        payload: {
          ...started.providerThreads.find((thread) => thread.id === providerThreadId)!,
          providerSessionId: ProviderSessionId.make("session:gone"),
        },
      });
      yield* send(threadId, "follow", "queue_after_active");
      const backgroundItemId = TurnItemId.make("item:stop-completed-turn:background");
      if (action === "Guarded Stop") {
        yield* apply({
          type: "turn-item.updated",
          runId: run.id,
          occurredAt: now,
          payload: {
            id: backgroundItemId,
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: (started.turnItems.at(-1)?.ordinal ?? 0) + 10,
            status: "running",
            type: "command_execution",
            title: "Background command",
            input: "sleep",
            output: "",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make("event:stop-completed-turn:terminal"),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        });
      }

      if (action !== "Force stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-completed-turn"),
          threadId,
          ...(action === "Guarded Stop" ? { expectedRunId: run.id } : {}),
        });
      } else {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.forceStopThread({ threadId });
      }
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.notEqual(stopped.runs[0]?.status, "running", "the stopped run is still running");
      assert.deepInclude(stopped.attempts[0], { status: "completed", completedAt: now });
      if (action === "Guarded Stop") {
        assert.equal(
          stopped.turnItems.find(({ id }) => id === backgroundItemId)?.status,
          "interrupted",
        );
        assert.include(stopped.runs[1], { status: "queued" });
        assert.notEqual(stopped.runs[1]?.queueHeld, true);
        return;
      }
      assert.isTrue(
        stopped.turnItems.some((item) => item.type === "run_interrupt_result"),
        "the stopped run has no interrupt result",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { followUp: "started its turn", startedBeforeRelease: true },
  { followUp: "was promoted", startedBeforeRelease: false },
  { followUp: "switched provider instance", startedBeforeRelease: true, switchesInstance: true },
  { followUp: "has fresh context", startedBeforeRelease: true, freshContext: true },
])(
  "Force stop keeps only the session of a queued follow-up that $followUp",
  ({ startedBeforeRelease, switchesInstance = false, freshContext = false }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-force-stop-follow-up");
      const driver = adapter.driver;
      const otherInstanceId = ProviderInstanceId.make("codex-other");
      const eventQueues = new Map<
        ProviderSessionId,
        Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>
      >();
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const interrupted: Array<ProviderAdapter.ProviderAdapterV2InterruptInput> = [];
      let opened = 0;
      // Fresh context on a one-thread-per-session provider puts the follow-up on its own session.
      // The session itself reports shared threads so fresh-context cleanup leaves the stopped
      // run's session to Force stop, as pending background work would.
      const adapterCapabilities = freshContext
        ? {
            ...CodexProviderCapabilitiesV2,
            sessions: {
              ...CodexProviderCapabilitiesV2.sessions,
              supportsMultipleProviderThreadsPerSession: false,
            },
          }
        : CodexProviderCapabilitiesV2;
      const liveAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(adapterCapabilities),
        openSession: (input) =>
          Effect.gen(function* () {
            opened += 1;
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            eventQueues.set(input.providerSessionId, events);
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: (interrupt) => Effect.sync(() => interrupted.push(interrupt)),
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      });
      // The settlement promotes the follow-up; optionally its turn starts before Force stop releases.
      const layerSessionsStartingFollowUpFirst = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            ...sessions,
            releaseUnlessBusy: (input) =>
              (startedBeforeRelease ? worker.drain().pipe(Effect.orDie) : Effect.void).pipe(
                Effect.andThen(sessions.releaseUnlessBusy(input)),
              ),
          });
        }),
      );
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provide(layerSessionsStartingFollowUpFirst),
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-force-stop-follow-up" },
              ProviderAdapterRegistry.layerFromAdapters([
                liveAdapter(instanceId),
                liveAdapter(otherInstanceId),
              ]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:force-stop-follow-up");
        const runningTurn = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:force-stop-follow-up"),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Force stop follow-up",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRunning = yield* runningTurn;
        yield* send(threadId, "first", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(firstRunning);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:force-stop-follow-up"),
          threadId,
          messageId: MessageId.make("message:force-stop-follow-up"),
          text: "follow-up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(switchesInstance
            ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
            : {}),
          ...(freshContext ? { freshContext } : {}),
          createdBy: "user",
          creationSource: "web",
        });

        const result = yield* threads.forceStopThread({ threadId });
        yield* worker.drain();

        assert.deepEqual(
          started.map((turn) => turn.runOrdinal),
          [1, 2],
          "the queued follow-up did not start its turn",
        );
        assert.equal(
          opened,
          switchesInstance || freshContext ? 2 : 1,
          "Force stop tore down the session the follow-up was promoted onto",
        );
        const [stopped, followUp] = [started[0]!, started[1]!];
        const providerSessionId = followUp.providerThread.providerSessionId!;
        assert.equal(
          yield* sessions.isLive(stopped.providerThread.providerSessionId!),
          !switchesInstance && !freshContext,
          "Force stop kept the stopped run's session for a follow-up on another session",
        );
        assert.isFalse(
          interrupted.some((interrupt) =>
            String(interrupt.providerTurnId).includes(followUp.attemptId),
          ),
          "Force stop of the first run interrupted the follow-up's turn",
        );
        assert.isTrue(
          yield* sessions.isLive(providerSessionId),
          "Force stop of the first run released the session the follow-up's turn is running on",
        );
        assert.deepEqual(
          result,
          { outcome: "released", sharedWithThreadIds: [] },
          "Force stop detached the thread the follow-up runs on as if its session were shared",
        );

        // The first run's provider never confirms the stop; the follow-up's turn ends normally.
        yield* Queue.offer(eventQueues.get(providerSessionId)!, {
          type: "turn.terminal",
          driver,
          providerThreadId: followUp.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
          runOrdinal: followUp.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* worker.drain();
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(
          yield* sessions.isLive(providerSessionId),
          "the stopped run's unconfirmed turn kept the session from going idle",
        );
      }).pipe(Effect.provide(layerLive));
    }),
);

it.effect(
  "a child the user resumes after the parent's Stop wakes the parent when it finishes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-resume-parent");
      yield* createWatchingThread(parentThreadId, 3);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "resumed child task");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const stopCommandId = CommandId.make("stop-resume-parent");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: stopCommandId,
        threadId: parentThreadId,
        runId: parentRun.id,
        holdQueue: true,
      });
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      yield* orchestrator.recoverDelegatedTasks;
      const interrupted = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(interrupted.status, "interrupted");
      const childTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      assert.equal(childTask.status, "interrupted");

      // The user presses Resume on the stopped child.
      const resumeMessageId = MessageId.make("message:stop-resume-child:resume");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume:stop-resume-child"),
        threadId: childThreadId,
        messageId: resumeMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: interrupted.id,
        createdBy: "user",
        creationSource: "web",
      });
      const resumed = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.userMessageId === resumeMessageId,
      )!;
      assert.isDefined(resumed.delegatedTaskId);

      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:answer"),
        type: "message.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: {
          id: MessageId.make("message:stop-resume-child:answer"),
          threadId: childThreadId,
          runId: resumed.id,
          nodeId: null,
          role: "assistant",
          text: "CHILD_DONE",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;

      const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === resumed.delegatedTaskId,
      );
      assert.equal(followup?.status, "completed");
      // The resume came after the Stop, so its result is owed to the parent like any follow-up's.
      assert.notEqual(followup?.completionDelivery?.state, "disposed");
      // Reopening the cohort for the follow-up must not drop the Stop note for the interrupted task.
      const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(
        pendingStoppedDelegatedTasks({
          providerThreadId: parentRun.providerThreadId,
          runs: parentProjection.runs,
          providerTurns: parentProjection.providerTurns,
          attempts: parentProjection.attempts,
          subagents: parentProjection.subagents,
          compactionMessageIds: new Set(),
        }).map((task) => task.id),
        [childTask.id],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop reaches the provider while a steer on the same turn is still running", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("thread-stop-behind-steer");
    const driver = adapter.driver;
    const steerStarted = yield* Deferred.make<void>();
    const blockingSteerAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${input.providerSessionId}:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${turn.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              }).pipe(Effect.asVoid),
            // Cursor holds run.steer for minutes while the agent waits on its subagents.
            steerTurn: () =>
              Deferred.succeed(steerStarted, undefined).pipe(Effect.andThen(Effect.never)),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerLive = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EventStore.layer.pipe(Layer.provide(layerDatabase)),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-stop-behind-steer" },
            ProviderAdapterRegistry.layerFromAdapters([blockingSteerAdapter]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:stop-behind-steer");
      const runningTurn = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stop-behind-steer"),
        threadId,
        projectId: ProjectId.make("project:thread-stop"),
        title: "Stop behind steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(threadId, "work", "start_immediately");
      yield* worker.drain();
      yield* Fiber.join(runningTurn);
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer:stop-behind-steer"),
        threadId,
        messageId: MessageId.make("message:stop-behind-steer:steer"),
        text: "Also do this.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: run.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerStarted);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-behind-steer"),
        threadId,
      });
      const stopEffects = yield* outbox.listByCommandId(CommandId.make("stop-behind-steer"));
      assert.deepEqual(
        stopEffects.map((effect) => `${effect.request.type}:${effect.status}`),
        ["provider-turn.interrupt:pending"],
      );
      const next = yield* outbox.claimNext({ workerId: "stop-behind-steer-worker" });
      assert.equal(
        Option.getOrUndefined(next)?.request.type,
        "provider-turn.interrupt",
        "Stop waited behind a steer the provider had not answered",
      );
    }).pipe(Effect.provide(layerLive));
  }),
);
