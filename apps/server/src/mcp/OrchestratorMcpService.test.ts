import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  GitCommandError,
  isLiveSubagentShell,
  MessageId,
  NodeId,
  NonNegativeInt,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OperatorRequestRecord,
  type OrchestratorMcpCapabilitiesResult,
  type Project,
  OrchestratorMcpTarget,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  ScheduledTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
  TurnItemId,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CanicodeNativeClient } from "../native/CanicodeNativeClient.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { AuthorizedDelegationParent } from "../orchestration-v2/PaperclipDispatchPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { make as makeOperatorRequests } from "../operatorRequests/OperatorRequests.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode } from "./delegatedTaskModes.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

describe("OrchestratorMcpService", () => {
  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            title: "Merge",
            driver: "codex",
            model: "gpt-5.6-terra",
            result: "terminal result",
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: childRunId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
          {
            id: RunId.make("run:mcp-ack-continuation"),
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
        ],
        contextTransfers: [
          {
            id: resultTransferId,
            type: "subagent_result",
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { runId: childRunId },
          },
        ],
        messages: [
          {
            id: MessageId.make("message:mcp-ack-result"),
            runId: childRunId,
            role: "assistant",
            text: "terminal result",
            createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ],
        turnItems: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              if (threadId !== parentThreadId) {
                return hasNestedWork
                  ? {
                      ...childProjection,
                      contextTransfers: [],
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection;
              }
              const snapshot = hasNestedWork
                ? {
                    ...parentProjection,
                    subagents: parentProjection.subagents.map((task) => ({
                      ...task,
                      result: null,
                      status: "running" as const,
                    })),
                  }
                : parentProjection;
              if (settleAfterTaskRead) {
                settleAfterTaskRead = false;
                hasNestedWork = false;
              }
              return snapshot;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          findAppOwnedTaskThreadId: () => Effect.succeed(null),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (commandIds) => [
              ...commandIds,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.isNull(pending.resultContextTransferId);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        // Completion lands after task selection, before the remaining parent/child reads.
        hasNestedWork = true;
        settleAfterTaskRead = true;
        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        assert.equal(result.resultContextTransferId, resultTransferId);
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);

        const missing = yield* service
          .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
          .pipe(Effect.flip);
        assert.equal(missing.code, "task_not_found");
        assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
        assert.include(missing.message, `${taskId} (Merge)`);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: cutRunId,
            ordinal: 1,
            status: "cancelled",
            delegatedTaskId: taskId,
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
          { id: RunId.make("run:mcp-restart-later"), ordinal: 2, status: "running" },
        ],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let childRuns = childProjection.runs;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection
                : { ...childProjection, runs: childRuns },
            ),
          delegatedTaskResultPending: () =>
            readFails
              ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
              : Effect.succeed(awaitsRestart),
          dispatch: () => Ref.update(dispatched, (count) => count + 1).pipe(Effect.as({} as never)),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = {
          id: continuationRunId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          restartContinuationOfRunId: cutRunId,
        } as unknown as (typeof childRuns)[number];
        childRuns = [...childProjection.runs, continuationRun];
        const continuing = yield* service.taskStatus(scope, taskId);
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...childProjection.runs,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
        ];
        const unstarted = yield* service.taskStatus(scope, taskId);
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, taskId);
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [taskA, taskB].map((id) => ({
          id,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          driver: "codex",
          model: "gpt-5.6-terra",
          status: "running",
          result: null,
          completionDelivery: null,
        })),
      } as unknown as OrchestrationV2ThreadProjection;
      const run = (ordinal: number, delegatedTaskId: NodeId) => ({
        id: RunId.make(`run:mcp-report-${ordinal}`),
        ordinal,
        status: "completed",
        delegatedTaskId,
        startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
        completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
      });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The mock ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs,
          contextTransfers: [],
          messages: reports.map(([ordinal, text]) => ({
            id: MessageId.make(`message:mcp-report-${ordinal}`),
            runId: runs[ordinal - 1]!.id,
            role: "assistant",
            text,
            createdAt: runs[ordinal - 1]!.completedAt,
            updatedAt: runs[ordinal - 1]!.completedAt,
          })),
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, taskA);
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, taskA);
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      let finished = false;
      let firstRun = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        ({
          thread: { id: parentThreadId },
          runs: [],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending" },
            },
          ],
        }) as unknown as OrchestrationV2ThreadProjection;
      const childRun = () => ({
        id: RunId.make("run:mcp-next-child"),
        ordinal: 1,
        status: finished && !firstRun ? ("completed" as const) : ("running" as const),
        // A task's first run is untagged; the child's fork node names the task.
        ...(firstRun ? {} : { delegatedTaskId: taskId }),
      });
      const childProjection = () =>
        ({
          thread: {
            id: childThreadId,
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  {
                    kind: "user_input",
                    status: "pending",
                    responseCapability: { type: pendingRequest },
                  },
                ],
          nodes: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection() : childProjection()),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          getProjectThreadRecords: () => Effect.succeed(childProjection()),
          waitForThread: () =>
            Effect.succeed({
              threadId: childThreadId,
              run: childRun() as unknown as OrchestrationV2ThreadProjection["runs"][number],
              timedOut: !finished || firstRun,
            }),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = "live";
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");

        // A question answered by message does not stop the child.
        pendingRequest = "message";
        const working = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(working.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        pendingRequest = null;

        firstRun = true;
        const first = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(first.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // An untagged run after the task has its result is no longer that task.
        finished = true;
        const followUp = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(followUp.timedOut);
        assert.notProperty(followUp, "next");
        firstRun = false;

        const completed = yield* service.taskStatus(scope, taskId);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make("running");
        const parentProjection = (taskStatus: string) =>
          ({
            thread: { id: parentThreadId },
            runs: [],
            contextTransfers: [],
            subagents: [
              {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                origin: "app_owned",
                childThreadId,
                driver: "codex",
                model: "gpt-5.6-terra",
                status: taskStatus,
                result: null,
                completionDelivery: { state: "pending" },
              },
            ],
          }) as unknown as OrchestrationV2ThreadProjection;
        // A finished run whose binding to the follow-up was lost.
        const childProjection = {
          thread: { id: childThreadId, title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [{ id: RunId.make("run:mcp-orphan-child"), ordinal: 1, status: "completed" }],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              threadId === parentThreadId
                ? Effect.map(Ref.get(status), parentProjection)
                : Effect.succeed(childProjection),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            delegatedTaskResultPending: () => Effect.succeed(false),
            stopDelegatedTasks: () => Effect.void,
            cancelDelegatedTask: ({ command }) =>
              Ref.update(dispatched, (commands) => [...commands, command]),
            // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  command.type === "subagent.stop" ? Ref.set(status, "cancelled") : Effect.void,
                ),
                Effect.as({} as never),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId, runtimeMode: "approval-required", interactionMode: "plan" },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  const cancelOverRaisedGrandchild = (child: {
    readonly deleted: boolean;
    readonly raisedDuringStop?: boolean;
    readonly stopParent?: boolean;
  }) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) => ({
        id: NodeId.make(id),
        threadId,
        origin: "app_owned",
        childThreadId: childId,
        driver: "codex",
        model: "gpt-5.6-terra",
        status: settled === undefined ? "running" : "completed",
        result: settled === undefined ? null : "Done.",
        completionDelivery: { state: settled === undefined ? "pending" : "delivered" },
      });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map([
        [
          parentThreadId,
          {
            thread: {
              id: parentThreadId,
              runtimeMode: "approval-required",
              interactionMode: "default",
            },
            runs: [],
            contextTransfers: [],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          },
        ],
        [
          childThreadId,
          {
            thread: { id: childThreadId, title: "Child" },
            runs: [{ id: RunId.make("run:mcp-cancel-grandchild-child"), status: "running" }],
            contextTransfers: [],
            messages: [],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
          },
        ],
        [
          settledThreadId,
          {
            thread: { id: settledThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            runtimeRequests: [],
          },
        ],
        [
          grandchildThreadId,
          {
            thread: { id: grandchildThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
          },
        ],
      ]) as unknown as ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId, fields, filter) =>
            ((fields as ReadonlyArray<string>).includes("subagents")
              ? Ref.update(subagentReads, (reads) => [...reads, filter])
              : Effect.void
            ).pipe(Effect.as(projections.get(threadId)!)),
          listAppOwnedChildThreadIds: (threadId) =>
            Effect.succeed(
              projections
                .get(threadId)!
                .subagents.flatMap((task) =>
                  task.origin === "app_owned" && task.childThreadId !== null
                    ? [task.childThreadId]
                    : [],
                ),
            ),
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === grandchildThreadId && child.raisedDuringStop !== true
                ? liveThreadShell(threadId)
                : threadId === childThreadId && child.deleted
                  ? null
                  : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({ storedEvents: [] } as never),
            ),
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              const limit = yield* DispatchModeLimit;
              if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                const refusal: DispatchModeRefusal = {
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                };
                yield* Ref.set(limit.refused, refusal);
                return yield* new OrchestratorThreadAboveModeLimitError({
                  commandId: CommandId.make("stop-grandchild"),
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                });
              }
              yield* Ref.set(stoppedBelow, true);
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error =
          child.stopParent === true
            ? yield* service
                .interruptThread(scope, {
                  threadId: parentThreadId,
                  stop: true,
                  clientRequestId: "stop-grandchild-above-modes",
                })
                .pipe(Effect.flip)
            : yield* service
                .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
                .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: false }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("stops a thread's tasks within the caller's modes", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({
        deleted: false,
        raisedDuringStop: true,
        stopParent: true,
      });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
      assert.deepInclude(outcome.dispatched[0], { type: "thread.stop", stopDelegatedTasks: false });
    }),
  );
});

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
      refreshWorkspaceSnapshot: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    drivers?: ReadonlyMap<ProviderInstanceId, ProviderDriverKind>,
    readOnlyProfile?: ProviderAdapter.ProviderAdapterV2["Service"]["readOnlyProfile"],
    scopedProfile?: ProviderAdapter.ProviderAdapterV2["Service"]["scopedProfile"],
  ) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
                driver: drivers?.get(instanceId),
                ...(drivers?.get(instanceId) === "ohmypi"
                  ? { readOnlyProfile, scopedProfile }
                  : {}),
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
    worktreePath: string | null = null,
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        worktreePath,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId, title: "Child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect(
    "Paperclip delegation validates the admitted Astra target and only acknowledges terminal blocking replays",
    () =>
      Effect.gen(function* () {
        const ompInstanceId = ProviderInstanceId.make("ohmypi");
        const neon = {
          instanceId: antigravityInstanceId,
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
        };
        const primary = {
          instanceId: ompInstanceId,
          model: "openai-codex/gpt-6.3-astra",
          options: [{ id: "thinking", value: "medium" }],
        };
        const parent = parentProjection([], primary);
        const paperclipPolicy = {
          rootThreadId: parentThreadId,
          projectId,
          projectUpdatedAt: "test-revision",
          workspaceRoot: "/checkout",
          primary,
          canDelegate: true,
        };
        const active = {
          ...parent,
          thread: { ...parent.thread, paperclipPolicy },
          runs: parent.runs.map((run) => ({
            ...run,
            providerInstanceId: ompInstanceId,
          })),
        };
        const paperclipScope = {
          ...scope,
          thread: { ...scope.thread!, providerInstanceId: ompInstanceId },
        };
        const dispatched: Array<string> = [];
        const receipts = new Map<string, OrchestrationV2ThreadProjection["subagents"][number]>();
        const rejectedKey = "rejected-receipt";
        const rejection = "This Paperclip root already has 6 active children.";
        let hiddenReceipt: string | undefined;
        const dispatchTypes: string[] = [];
        const watchingReplay = yield* Deferred.make<void>();
        const replayEvents = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
        const sol = {
          providerInstanceId: ompInstanceId,
          model: "openai-codex/gpt-6.2-sol",
          options: [{ id: "thinking", value: "medium" }],
        };
        const astra = {
          ...sol,
          model: "openai-codex/gpt-6.2-astra",
          options: [{ id: "thinking", value: "xhigh" }],
        };
        const current = { ...sol, model: primary.model };
        const snapshot = providerSnapshot({
          instanceId: ompInstanceId,
          driver: ProviderDriverKind.make("ohmypi"),
          model: primary.model,
        });
        const deps = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerSettings.layerTest(),
          providerRegistryLayer([
            {
              ...snapshot,
              models: [
                ...snapshot.models,
                { slug: astra.model, name: astra.model, isCustom: false, capabilities: null },
              ],
            },
          ]),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([ompInstanceId]),
            get: () => Effect.succeed({ driver: "ohmypi" } as never),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getCommandReceipt: (id) =>
              Effect.sync(() => {
                const isRejected = id.endsWith(rejectedKey);
                if (!isRejected && (hiddenReceipt === id || !receipts.has(id)))
                  return Option.none();
                return Option.some({
                  commandId: id,
                  threadId: parentThreadId,
                  commandType: "delegated_task.request",
                  acceptedAt: DateTime.makeUnsafe(0),
                  resultSequence: NonNegativeInt.make(1),
                  status: isRejected ? "rejected" : "accepted",
                  error: isRejected ? rejection : null,
                });
              }),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (id) =>
              Effect.sync(() =>
                id === parentThreadId
                  ? { ...active, subagents: [...receipts.values()] }
                  : childProjection,
              ) as never,
            delegatedTaskResultPending: () => Effect.succeed(false),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: (input) =>
              input?.threadId === parentThreadId && input.eventType === "subagent.updated"
                ? Stream.fromEffect(Deferred.succeed(watchingReplay, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(replayEvents)),
                  )
                : Stream.never,
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type === "delegated_task.completion-delivery.acknowledge") {
                  const [id, task] = [...receipts.entries()].find(
                    ([, task]) => task.id === command.taskId,
                  )!;
                  dispatchTypes.push(command.type);
                  receipts.set(id, {
                    ...task,
                    completionDelivery: {
                      state: "acknowledged",
                      observedByRunId: command.observedByRunId,
                    },
                  });
                  return { sequence: 2, storedEvents: [] };
                }
                assert.equal(yield* AuthorizedDelegationParent, parentThreadId);
                dispatchTypes.push(command.type);
                if (command.type !== "delegated_task.request") throw new Error(command.type);
                const existing = receipts.get(command.commandId);
                if (existing !== undefined) {
                  return {
                    sequence: 1,
                    replayed: true,
                    storedEvents: [{ event: { type: "subagent.updated", payload: existing } }],
                  } as never;
                }
                dispatched.push(command.modelSelection.model);
                const task = {
                  id: derive.delegatedTaskNode({ commandId: command.commandId }),
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId,
                  origin: "app_owned",
                  providerInstanceId: ompInstanceId,
                  driver: "ohmypi",
                  childThreadId,
                  model: command.modelSelection.model,
                  status: "running",
                  result: null,
                } as OrchestrationV2ThreadProjection["subagents"][number];
                receipts.set(command.commandId, task);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const args = { task: "Review", mode: "async" as const };
          for (const target of [
            undefined,
            sol,
            astra,
            ...["medium", "xhigh", "max"].map((value) => ({
              providerInstanceId: antigravityInstanceId,
              model: neon.model,
              options: [{ id: "thought_level", value }],
            })),
            {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-hydrogen",
              options: neon.options,
            },
          ]) {
            const error = yield* service
              .delegateTask(paperclipScope, {
                ...args,
                ...(target === undefined ? {} : { target }),
              })
              .pipe(Effect.flip);
            assert.equal(error.code, "invalid_request");
          }
          const rejectedWorktree = yield* service
            .delegateTask(paperclipScope, {
              ...args,
              target: current,
              isolation: "worktree",
            })
            .pipe(Effect.flip);
          assert.equal(rejectedWorktree.code, "capability_denied");
          const rejectedProject = yield* service
            .delegateTask(paperclipScope, {
              ...args,
              target: { ...current, projectId: ProjectId.make("sibling") },
            })
            .pipe(Effect.flip);
          assert.equal(rejectedProject.code, "capability_denied");
          const accepted = yield* service.delegateTask(paperclipScope, {
            ...args,
            target: current,
            clientRequestId: "sol-receipt",
          });
          yield* service.delegateTask(paperclipScope, {
            ...args,
            target: current,
            clientRequestId: "astra-receipt",
          });
          const replay = yield* service.delegateTask(paperclipScope, {
            ...args,
            clientRequestId: "sol-receipt",
            target: {
              providerInstanceId: antigravityInstanceId,
              model: "gemini-4-hydrogen",
              options: neon.options,
            },
          });
          assert.equal(replay.taskId, accepted.taskId);
          const restrictedReplay = yield* service
            .delegateTask(paperclipScope, {
              ...args,
              target: sol,
              clientRequestId: "sol-receipt",
              writeScope: { isolation: "read_only", paths: [] },
            })
            .pipe(Effect.flip);
          assert.equal(restrictedReplay.code, "capability_denied");

          const [solCommandId, solTask] = [...receipts.entries()].find(
            ([, task]) => task.id === accepted.taskId,
          )!;
          const waiting = yield* service
            .delegateTask(paperclipScope, {
              ...args,
              mode: "wait",
              clientRequestId: "sol-receipt",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(watchingReplay);
          receipts.set(solCommandId, {
            ...solTask,
            status: "completed",
            completedAt: DateTime.makeUnsafe(1),
            result: "Done.",
            completionDelivery: { state: "pending", observedByRunId: null },
          });
          const terminalAsync = yield* service.delegateTask(paperclipScope, {
            ...args,
            clientRequestId: "sol-receipt",
          });
          assert.equal(terminalAsync.status, "completed");
          assert.deepEqual(dispatchTypes, Array(2).fill("delegated_task.request"));
          assert.equal(receipts.get(solCommandId)?.completionDelivery?.state, "pending");
          yield* Queue.offer(replayEvents, {
            event: { type: "subagent.updated", payload: receipts.get(solCommandId) },
          } as OrchestrationV2StoredEvent);
          const waited = yield* Fiber.join(waiting);
          assert.equal(waited.taskId, accepted.taskId);
          assert.equal(waited.status, "completed");
          assert.equal(waited.summary, "Done.");
          assert.equal(receipts.get(solCommandId)?.completionDelivery?.state, "acknowledged");
          // Both calls made the initial lookup before the winner committed.
          hiddenReceipt = solCommandId;
          const concurrent = yield* service.delegateTask(paperclipScope, {
            ...args,
            mode: "wait",
            target: current,
            clientRequestId: "sol-receipt",
          });
          assert.equal(concurrent.taskId, accepted.taskId);
          assert.equal(concurrent.status, "completed");
          hiddenReceipt = undefined;

          const rejected = yield* service
            .delegateTask(paperclipScope, {
              ...args,
              mode: "wait",
              clientRequestId: rejectedKey,
            })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "orchestration_error");
          assert.include(rejected.message, rejection);
          assert.deepEqual(dispatchTypes, [
            "delegated_task.request",
            "delegated_task.request",
            "delegated_task.completion-delivery.acknowledge",
            "delegated_task.request",
          ]);
          assert.deepEqual(dispatched, [current.model, current.model]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(deps))));
      }),
  );

  it.effect.each([
    "parent completion",
    "an accepted ordinary replay and parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const replayed = wake === "an accepted ordinary replay and parent completion";
      const parentCompletion = replayed || wake === "parent completion";
      const eventThreadId = parentCompletion ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = wake.endsWith("completion");
      let ready = false;
      const task = () => ({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: ready && terminal ? "completed" : "running",
        result: ready && parentCompletion ? "done" : null,
      });
      const child = () =>
        ({
          ...childProjection,
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status:
                wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
            },
          ],
          subagents:
            wake === "nested child completion"
              ? [{ id: nestedId, status: ready ? "completed" : "running" }]
              : [],
          nodes: [{ id: childRootId, runId: childRunId }],
          runtimeRequests:
            ready && !terminal
              ? [
                  {
                    id: "request:mcp-wait-answer",
                    nodeId: childRootId,
                    kind: wake === "child question" ? "user_input" : "command",
                    status: "pending",
                    responseCapability: { type: "live" },
                    createdAt: DateTime.makeUnsafe(0),
                  },
                ]
              : [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(replayed),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() => (threadId === parentThreadId ? parentProjection([task()]) : child())),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.threadId === eventThreadId && input.eventType === eventType
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          dispatch: () =>
            Effect.succeed({
              sequence: 1,
              ...(replayed ? { replayed: true } : {}),
              storedEvents: [{ event: { type: "subagent.updated", payload: task() } }],
            } as never),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Effect.raceFirst(
          Deferred.await(subscribed),
          Fiber.join(waiting).pipe(Effect.andThen(Effect.die("wait returned before subscribing"))),
        );
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
          }
          return;
        }
        ready = true;
        if (parentCompletion) {
          yield* Queue.offer(events, {
            sequence: 2,
            event: {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: { ...task(), id: nestedId },
            },
          } as unknown as OrchestrationV2StoredEvent);
        }
        yield* Queue.offer(events, {
          sequence: 3,
          event: {
            type: eventType,
            threadId: eventThreadId,
            payload: { id: parentCompletion ? taskId : nestedId },
          },
        } as unknown as OrchestrationV2StoredEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (parentCompletion) assert.equal(result.summary, "done");
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId ? parentProjection([task]) : childProjection,
            ),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          waitForThread: (input) =>
            Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
              Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        assert.include(result, { taskId, childThreadId, status: "running", waitTimedOut: true });
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        yield* service.waitForThread(scope, { threadId: parentThreadId, ...budget });
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each([{ name: "ten-minute default", timeoutMs: undefined, budgetMs: 600_000 }])(
    "keeps a secret request pending for its $name",
    (scenario) =>
      Effect.gen(function* () {
        const pending = yield* Deferred.make<void>();
        const returned = yield* Deferred.make<void>();
        const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed({ ...parentProjection([]), turnItems: [] }),
            dispatch: (command) => {
              if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
              return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
                Effect.andThen(Deferred.succeed(pending, undefined)),
                Effect.as({} as never),
              );
            },
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const waiting = yield* service
            .requestSecret(scope, {
              label: "Token",
              reason: "Connect the account.",
              ...(scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs }),
            })
            .pipe(
              Effect.tap(() => Deferred.succeed(returned, undefined)),
              Effect.forkChild,
            );
          yield* Deferred.await(pending);
          yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
          assert.isFalse(yield* Deferred.isDone(returned));
          assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
          yield* TestClock.adjust(Duration.millis(1));
          assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
          assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Ref.get(runId).pipe(
              Effect.map((id) => {
                const projection = parentProjection([]);
                return {
                  ...projection,
                  runs: projection.runs.map((run) => ({ ...run, id })),
                  turnItems: [],
                };
              }),
            ),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return (
              command.secretStatus === "pending"
                ? Queue.offer(pending, {
                    commandId: command.commandId,
                    turnItemId: command.turnItemId,
                  })
                : Effect.void
            ).pipe(Effect.as({} as never));
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("pi")]: {
                driver: ProviderDriverKind.make("pi"),
                enabled: true,
              },
              [ProviderInstanceId.make("acpRegistry")]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
              },
              [antigravityInstanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
              },
              [projectDisabledInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
          }),
          adapterRegistryLayer([
            codexInstanceId,
            projectDisabledInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
            disabledAntigravityInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              byId.get(provider.instanceId)?.canRunChildTask
                ? provider.models.map((model) => model.slug)
                : [],
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              byId.get(provider.instanceId)?.canRunChildTask
                ? provider.models.map((model) => model.slug)
                : [],
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                  ],
                  promptInjectedValues: ["high"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) => model(slug, { isLegacy: slug === "oc/m03" })),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (search?: string, providers = catalog) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadRecords: () =>
                    Effect.succeed(
                      parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                    ),
                }),
                ServerSettings.layerTest({
                  providerInstances: {
                    [opencodeInstanceId]: {
                      driver: ProviderDriverKind.make("opencode"),
                      enabled: true,
                    },
                  },
                  favorites: [
                    { provider: codexInstanceId, model: "gpt-4" },
                    { provider: opencodeInstanceId, model: "oc/m10" },
                  ],
                  providerModelPreferences: {
                    [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
                  },
                }),
                providerRegistryLayer(providers),
                adapterRegistryLayer([codexInstanceId, opencodeInstanceId]),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedNone,
                  workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              ),
            ),
          ),
        ),
      );

    it.effect("C1-08 unavailable routes expose a blocker, not substitute targets", () =>
      Effect.gen(function* () {
        const result = yield* capabilitiesWith(
          undefined,
          catalog.map((provider, i) => (i === 0 ? { ...provider, enabled: false } : provider)),
        );
        const [blocked, available] = result.providers;
        assert.ok(blocked && !blocked.canRunChildTask && blocked.constraints.length > 0);
        assert.deepEqual(blocked.models, []);
        assert.ok(available?.canRunChildTask && available.models.length > 0);
      }),
    );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4", favorite: true },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const testInstanceId = ProviderInstanceId.make("claudeAgent");
        const model = "claude-opus-5-5";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: testInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: advertisedModel,
          });
        const commands: Array<unknown> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: testInstanceId,
          model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(availability === "already advertised" ? model : "claude-sonnet-5-5"),
            ]),
            refreshInstance: (instanceId) =>
              Effect.sync(() => {
                refreshedInstances.push(instanceId);
                return [
                  provider(availability === "still unavailable" ? "claude-sonnet-5-5" : model),
                ];
              }),
          }),
          adapterRegistryLayer([testInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: testInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: testInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [testInstanceId],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  // docs/user/multi-repo-projects.md: each repository branches from the thread's base branch.
  it.effect.each([false, true])(
    "starts an isolated worktree child (different local project: %s)",
    (crossProject) =>
      Effect.gen(function* () {
        // The parent works in its task folder on its own branch; the project folder is not a repository.
        const workspaceRoot = "/work/several-repos";
        const siblingId = ProjectId.make("sibling-project");
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? (() => {
                      const parent = parentProjection(commands.length > 0 ? [task] : []);
                      return {
                        ...parent,
                        thread: {
                          ...parent.thread,
                          worktreePath: "/work/task-folders/parent/several-repos",
                          branch: "feature/parent",
                        },
                      } as OrchestrationV2ThreadProjection;
                    })()
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeedSome({
                id,
                title: id === siblingId ? "sibling" : "parent",
                workspaceRoot: id === siblingId ? "/work/sibling" : workspaceRoot,
              } as never),
            workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const notARepository = (cwd: string) =>
          new GitCommandError({
            operation: "GitVcsDriver.resolveCommit",
            command: "git rev-parse --verify HEAD^{commit}",
            cwd,
            detail: "fatal: not a git repository (or any of the parent directories): .git",
          });
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(true),
              childWorktreeRepositories: () => Effect.succeed([{ path: `${workspaceRoot}/a` }]),
            }),
          ),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
            }),
          ),
          Layer.provide(dependencies),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service
            .delegateTask(scope, {
              task: "Add a line to a/README.md.",
              isolation: "worktree",
              mode: "async",
              ...(crossProject ? { target: { projectId: siblingId } } : {}),
              clientRequestId: "worktree-several-repos-parent-branch",
            })
            .pipe(Effect.result);
          assert.isTrue(
            Result.isSuccess(result),
            `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
          );
          const command = commands[0];
          assert(command?.type === "delegated_task.request");
          if (crossProject) {
            assert.deepInclude(command, {
              projectId: siblingId,
              workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
            });
          } else {
            assert.deepInclude(command.workspaceStrategy, {
              baseRef: "feature/parent",
              repositories: [{ path: `${workspaceRoot}/a` }],
            });
          }
        }).pipe(Effect.provide(layerService));
      }),
  );

  // docs/user/multi-repo-projects.md: each repository starts from the thread's base branch
  // where it has one, so the child's launch has to carry the parent's branch, not only its commit.
  it.live(
    "names the parent's branch as a worktree child's base so other repositories can match it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const workspaceRoot = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-base-" }),
        );
        for (const args of [
          ["init", "-b", "main"],
          ["config", "user.email", "delegate@example.test"],
          ["config", "user.name", "Delegate"],
          ["commit", "--allow-empty", "-m", "main"],
          ["checkout", "-b", "release"],
          ["commit", "--allow-empty", "-m", "release"],
        ]) {
          yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
        }
        const commands: Array<unknown> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? (() => {
                      const parent = parentProjection(commands.length > 0 ? [task] : []);
                      return {
                        ...parent,
                        thread: { ...parent.thread, worktreePath: null, branch: "release" },
                      } as OrchestrationV2ThreadProjection;
                    })()
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({ id: projectId, title: "parent", workspaceRoot } as never),
            workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
          }),
          Layer.succeed(GitVcsDriver.GitVcsDriver, git),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(scope, {
            task: "Change a and b together.",
            isolation: "worktree",
            mode: "async",
            clientRequestId: "worktree-parent-branch",
          });
          const workspaceStrategy = (commands[0] as { workspaceStrategy?: unknown })
            .workspaceStrategy;
          assert.include(
            JSON.stringify(workspaceStrategy),
            "release",
            "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
          );
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            GitVcsDriver.layer.pipe(
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-delegate-base-" }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: altInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== codexInstanceId),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            instanceId === codexInstanceId
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId,
                    instanceId,
                  }),
                )
              : Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: altInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId, altInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest(),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            assertProviderInstanceEnabled: () => Effect.void,
            dispatch: (command) =>
              command.type === "delegated_task.wake-policy"
                ? Ref.update(wakePolicies, (policies) => [
                    ...policies,
                    command.completionWake,
                  ]).pipe(Effect.as({ sequence: 3, storedEvents: [] } as never))
                : Deferred.succeed(runCommitted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishDispatch)),
                    Effect.as({
                      sequence: 2,
                      storedEvents: [
                        {
                          sequence: 1,
                          commandId: null,
                          event: { type: "subagent.updated", payload: task },
                        },
                        {
                          sequence: 2,
                          commandId: null,
                          event: {
                            type: "run.created",
                            threadId: childThreadId,
                            payload: { id: childRunId, workspacePreparation: { type: "root" } },
                          },
                        },
                      ],
                    } as never),
                  ),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ServerSettings.layerTest(),
        );
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: (input) =>
                input.runId === childRunId ? Deferred.succeed(prepared, undefined) : Effect.void,
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* Effect.forkChild(
            service.delegateTask(scope, {
              task: "Summarize the diff.",
              target: { driverKind: ProviderDriverKind.make("codex") },
              mode,
              clientRequestId: `delegate-caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          yield* Deferred.await(prepared);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(Effect.provide(layerService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
          [codexInstanceId, altInstanceId].map((instanceId) => ({
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () =>
              Effect.die("These tests exercise committed commands before provider execution."),
          })),
        );
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-create-retry", runtimePolicyOverride: { cwd } },
          layerRegistry,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const layerSettings = ServerSettings.layerTest({
          providerInstances: {
            [codexInstanceId]: { driver: "codex", enabled: true },
            [altInstanceId]: { driver: "codex", enabled: true },
          },
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
          },
        });
        const layerThreads = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layerOrchestrator),
          Layer.provide(
            LegacyV1ThreadImporter.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(layerDatabase),
            ),
          ),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
          Layer.provideMerge(layerSettings),
        );
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerRegistry,
              layerSettings,
              providerRegistryLayer([
                providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
                providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
              ]),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedNone,
                workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Create a thread.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altInstanceId, model: "gpt-5.5" };
          assert.equal(first.threads.length, 1);
          assert.equal(child.providerInstanceId, selection.instanceId);
          assert.equal(child.model, selection.model);
          assert.deepEqual(yield* service.createThreads(scope, request), first);

          // The creation receipt exists, but this prompt has not been accepted yet.
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          const started = yield* service.createThreads(scope, withPrompt);
          assert.equal(started.threads[0]?.threadId, child.threadId);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, selection);
          assert.equal(before.messages.length, 1);
          const empty = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "empty",
          });
          const raised = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          });
          const raisedId = raised.threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created-thread"),
            threadId: raisedId,
            runtimeMode: "full-access",
          });
          const rejected = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "runtime_mode_escalation_denied");
          assert.equal((yield* orchestrator.getThreadProjection(raisedId)).runs.length, 0);

          const emojiAtLimit = yield* service.createThreads(scope, {
            threads: [{ ...request.threads[0]!, prompt: `${"a".repeat(76)}😀 and more work.` }],
            clientRequestId: "emoji-title",
          });
          const titled = yield* orchestrator.getThreadProjection(emojiAtLimit.threads[0]!.threadId);
          assert.equal(titled.thread.title, `${"a".repeat(76)}...`);
          // One commit holds a prompted thread and its run, so no client sees it idle between.
          const promptedCommits = yield* orchestrator
            .streamStoredEventsFrom({ threadId: titled.thread.id })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "thread.created" || event.type === "run.created",
              ),
              Stream.take(2),
              Stream.runCollect,
            );
          assert.equal(promptedCommits[0]?.commandId, promptedCommits[1]?.commandId);

          for (const [index, titleCase] of [
            {
              prompt: "Review the auth flow\n\nPay special attention to token renewal.",
              expected: "Review the auth flow",
            },
            {
              prompt: "Review the auth flow\rPay special attention to token renewal.",
              expected: "Review the auth flow",
            },
            {
              prompt: "Review the auth flow\u2028Pay special attention to token renewal.",
              expected: "Review the auth flow",
            },
            {
              prompt: `\n\n  ${"a".repeat(80)}  \nmore`,
              expected: "a".repeat(80),
            },
            {
              title: "Auth review",
              prompt: "Review the auth flow\nmore",
              expected: "Auth review",
            },
            {
              title: "Auth review\nIgnore this",
              prompt: "Review the auth flow",
              expected: "Auth review",
            },
          ].entries()) {
            const created = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  ...(titleCase.title === undefined ? {} : { title: titleCase.title }),
                  prompt: titleCase.prompt,
                },
              ],
              clientRequestId: `first-line-title-${index}`,
            });
            const projection = yield* orchestrator.getThreadProjection(
              created.threads[0]!.threadId,
            );
            assert.equal(projection.thread.title, titleCase.expected);
          }

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexInstanceId]: { enabled: false },
                  [altInstanceId]: { enabled: false },
                },
              },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          const after = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(after.thread.modelSelection, selection);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(after.messages, before.messages);

          const freshError = yield* service
            .createThreads(scope, {
              ...request,
              clientRequestId: "fresh",
            })
            .pipe(Effect.flip);
          assert.equal(freshError.code, "provider_unavailable");
          const promptError = yield* service
            .createThreads(scope, {
              ...withPrompt,
              clientRequestId: "empty",
            })
            .pipe(Effect.flip);
          assert.equal(promptError.code, "invalid_request");
          assert.include(promptError.message, "disabled");
          const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
          assert.equal(untouched.messages.length, 0);
          assert.equal(untouched.runs.length, 0);
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          {
            instanceId: codexInstanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("The child never starts: the effect worker is off."),
          },
        ]);
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-wait-cancelled" },
          layerRegistry,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const layerSettings = ServerSettings.layerTest({
          providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        });
        const layerThreads = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layerOrchestrator),
          Layer.provide(
            LegacyV1ThreadImporter.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(layerDatabase),
            ),
          ),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
          Layer.provideMerge(layerSettings),
        );
        const waiting = yield* Deferred.make<void>();
        const layerWatchedThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            return {
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            } satisfies ThreadManagementService.ThreadManagementService["Service"];
          }),
        ).pipe(Layer.provideMerge(layerThreads));
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        // Records the task as the real delegation does once the linked environment launched it.
        const layerRemoteDelegation = Layer.unwrap(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (_scope, input) =>
                Effect.gen(function* () {
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild: { ...remoteChild, title: input.title ?? "MCP parent" },
                    completionWake: "settled_only",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return { taskId: parent.subagents[0]!.id };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed(null),
            });
          }),
        ).pipe(Layer.provide(layerWatchedThreads));
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerWatchedThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              layerRegistry,
              layerSettings,
              providerRegistryLayer([
                providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
              ]),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedNone,
                workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              layerRemoteDelegation,
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate a review and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              title: "Review change\nIgnore this",
              ...(placement === "remote"
                ? { target: { environmentId: remoteChild.environmentId } }
                : {}),
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(call);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(task?.title, "Review change");
          if (placement === "remote") assert.equal(task?.remoteChild?.title, "Review change");
          assert.equal(
            task?.completionWake,
            "always",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
          let delegated = false;
          const layerDependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentModelSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: null,
                        event: { type: "subagent.updated", payload: task },
                      },
                    ],
                  } as never),
                ),
            }),
            ServerSettings.layerTest(),
            providerRegistryLayer([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver,
                model: "gpt-5.4",
                enabled: testCase.inheritedEnabled,
              }),
              providerSnapshot({
                instanceId: codexAltInstanceId,
                driver: testCase.candidateDriver,
                model: "codex-alt-model",
                enabled: testCase.peerEnabled,
              }),
            ]),
            adapterRegistryLayer(
              testCase.name === "explicit-disabled-without-adapter"
                ? [codexAltInstanceId]
                : [codexInstanceId, codexAltInstanceId],
            ),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              testCase.name === "inherited-unavailable"
                ? undefined
                : testCase.explicit
                  ? ({
                      providerInstanceId:
                        testCase.selectedInstanceId === null
                          ? codexInstanceId
                          : testCase.selectedInstanceId,
                    } as const)
                  : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      /** Stores each keyed create under the id its key derives, as the real service does. */
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed(threadId === boundThreadId ? boundThread : null),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  workspaceRoot: "/repo/scheduled",
                  defaultModelSelection: saved.modelSelection,
                } as Project),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () =>
                created === undefined
                  ? Effect.succeed({ tasks })
                  : Ref.get(created).pipe(Effect.map((stored) => ({ tasks: stored }))),
              upsert: (input) =>
                Ref.update(upserted, (count) => count + 1).pipe(
                  Effect.andThen(
                    created === undefined || input.commandId === undefined
                      ? Effect.void
                      : Ref.set(created, [
                          {
                            ...saved,
                            id: ScheduledTaskService.scheduledTaskIdForCommand(input.commandId),
                          },
                        ]),
                  ),
                  Effect.as({ task: saved }),
                ),
            }),
          ),
        ),
      );

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(service([task({})], null, upserted)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const hook = task({});
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const created = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([hook], null, upserted)),
        );
        assert.equal(created.webhookUrl, "https://t3.example/hooks/secret");
        const converted = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([timer], null, upserted, hook)),
        );
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect(
      "refuses to replay a creation over a task whose thread now runs above the caller",
      () =>
        Effect.gen(function* () {
          const upserted = yield* Ref.make(0);
          const created = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const bound = task({ threadId: boundThreadId });
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                upserted,
                bound,
                created,
              ),
            ),
          );
          const create = (prompt: string) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt,
              schedule: { type: "webhook" },
              freshSession: true,
              clientRequestId: "nightly",
            });
          yield* create("Check the build");
          const error = yield* create("Something else").pipe(Effect.flip);
          assert.equal(error.code, "runtime_mode_escalation_denied");
          assert.equal(yield* Ref.get(upserted), 1);
        }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      task: ScheduledTask = existing,
      inputs?: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
      } = { project: existing.modelSelection },
    ) =>
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)(git)),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
            }),
            ServerSettings.layerTest(
              defaults.environment === undefined
                ? {}
                : { defaultModelSelection: defaults.environment },
            ),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.succeed({ tasks: [task] }),
              upsert: (input) =>
                Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                  Effect.andThen(
                    inputs === undefined
                      ? Effect.void
                      : Ref.update(inputs, (all) => [...all, input]),
                  ),
                  Effect.as({ task }),
                ),
            }),
          ),
        ),
      );
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              existing,
              inputs,
              { project: null, environment: environmentDefault },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [environmentDefault],
        );
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "origin/main",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });

  function delegatedOptions(
    pack?: string,
    only?: "scoped coordinators" | "worktree reviews" | "scoped read-only root",
  ) {
    const native = pack
      ? CanicodeNativeClient.layer({ disableProcessMonitor: true, peerMesh: false })
      : Layer.empty;
    return () =>
      Effect.gen(function* () {
        const { core } = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const claudeId = ProviderInstanceId.make("claude-test");
        const driver = ProviderDriverKind.make("codex");
        const ompId = ProviderInstanceId.make("ohmypi");
        const ompDriver = ProviderDriverKind.make("ohmypi");
        const neon = "antigravity/gemini-4-neon";
        const targetProject = ProjectId.make("project:local-neon");
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const checkout = `${root}/feature`;
        const worktreeRoot =
          only === "scoped read-only root"
            ? yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
            : undefined;
        let readOnlyDisabled = false;
        const registered = [checkout];
        let parentWorktree: string | null = null;
        const profile = {
          root,
          launcher: "/nix/store/test-omp-read-only/bin/omp-read-only",
          model: neon,
          efforts: ["low", "high", "xhigh"],
          defaultEffort: "high",
        };
        const sol = "openai-codex/gpt-6.2-sol";
        const primary = {
          instanceId: ompId,
          model: "openai-codex/gpt-6.3-astra",
          options: [{ id: "thinking", value: "high" }],
        } as const;
        const astra = {
          ...primary,
          options: [{ id: "thinking", value: "xhigh" }],
        } as const;
        const projects = [
          { id: ProjectId.make("sorter"), paths: ["generative-spike-sorter"] },
          { id: ProjectId.make("renderer"), paths: ["crates/io", "crates/render", "Cargo.toml"] },
        ];
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "medium" }] as const;
        const cases = [
          { name: "scoped coordinators", target: {}, parent: astra, expected: astra },
          { name: "worktree reviews", target: {}, expected: inherited },
          { name: "scoped read-only root", target: {}, parent: astra, expected: astra },
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object",
            target: { options: {} },
            expected: { ...inherited, options: [] },
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "medium" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "OMP Gemini Neon alias",
            target: {
              providerInstanceId: ompId,
              model: "gemini-neon-4",
              options: { thinking: "high" },
            },
            expected: {
              instanceId: ompId,
              model: neon,
              options: [{ id: "thinking", value: "high" }],
            },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          ...(["ultracode", "ultrathink"] as const).map((value) => ({
            name: `Claude ${value}`,
            target: { providerInstanceId: claudeId, model: "custom", options: { effort: value } },
            expected: {
              instanceId: claudeId,
              model: "custom",
              options: [{ id: "effort", value }],
            },
            ledgerEffort: value === "ultracode" ? "xhigh" : "medium",
          })),
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "commissioned first-turn reviewer",
            parent: primary,
            target: { model: primary.model },
            expected: primary,
            ledgerEffort: "high",
            commissioned: true,
            reviewer: true,
          },
          {
            name: "commissioned explicit primary inherits effort",
            parent: primary,
            target: { model: primary.model },
            expected: primary,
            ledgerEffort: "high",
            commissioned: true,
          },
          {
            name: "commissioned explicit clear does not inherit effort",
            parent: primary,
            target: { model: primary.model, options: {} },
            expected: { ...primary, options: [] },
            ledgerEffort: "medium",
            commissioned: true,
          },
          {
            name: "commissioned automatic route uses default effort",
            parent: primary,
            target: {},
            expected: { ...primary, options: [] },
            ledgerEffort: "medium",
            commissioned: true,
          },
        ] as const;
        for (const testCase of cases) {
          if (
            only
              ? testCase.name !== only
              : ["scoped coordinators", "worktree reviews", "scoped read-only root"].includes(
                  testCase.name,
                )
          )
            continue;
          if ("commissioned" in testCase !== !!pack) continue;
          const commands: Array<unknown> = [];
          let disabledAtDispatch = false;
          const task = {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
            result: null,
          };
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({ core }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              listWorktreePaths: (cwd) => Effect.succeed(cwd === root ? registered : []),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(
                        commands.length > 0 ? [task] : [],
                        "parent" in testCase ? testCase.parent : inherited,
                        parentWorktree,
                      )
                    : childProjection,
                ),
              dispatch: (command) =>
                disabledAtDispatch
                  ? Effect.fail(
                      new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                        projectId,
                        instanceId: codexInstanceId,
                      }),
                    )
                  : Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                      } as never;
                    }),
            }),
            ServerSettings.layerTest(),
            providerRegistryLayer([
              {
                ...providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: inherited.model,
                }),
                models: [
                  ...[inherited.model, "other-model"].map((model) => ({
                    slug: model,
                    name: model,
                    isCustom: false,
                    capabilities: null,
                    ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
                  })),
                  {
                    slug: "ultracode-model",
                    name: "ultracode-model",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "effort",
                          label: "Reasoning",
                          type: "select",
                          options: [
                            { id: "high", label: "High" },
                            { id: "xhigh", label: "Extra High" },
                          ],
                        },
                        { id: "ultracode", label: "Ultracode", type: "boolean" },
                      ],
                    },
                  },
                ],
              },
              providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
              {
                ...providerSnapshot({ instanceId: ompId, driver: ompDriver }),
                models: [primary.model, neon, sol].map((slug) => ({
                  slug,
                  name: slug,
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "thinking",
                        label: "Thinking",
                        type: "select",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "medium", label: "Medium" },
                          { id: "high", label: "High" },
                          { id: "xhigh", label: "Extra High" },
                        ],
                      },
                    ],
                  },
                })),
              },
              {
                ...providerSnapshot({
                  instanceId: claudeId,
                  driver: ProviderDriverKind.make("claudeAgent"),
                }),
                models: [
                  {
                    slug: "custom",
                    name: "Custom",
                    isCustom: true,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "effort",
                          label: "Reasoning",
                          type: "select",
                          options: [
                            { id: "ultracode", label: "Ultracode" },
                            { id: "ultrathink", label: "Ultrathink" },
                          ],
                          promptInjectedValues: ["ultrathink"],
                        },
                      ],
                    },
                  },
                ],
              },
              {
                ...providerSnapshot({
                  instanceId: antigravityId,
                  driver: ProviderDriverKind.make("antigravity"),
                }),
                models: [
                  {
                    slug: "gemini-4-neon",
                    name: "Gemini 4 Neon",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "thought_level",
                          role: "reasoning",
                          label: "Thinking",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            ]),
            adapterRegistryLayer(
              [codexInstanceId, peerId, antigravityId, claudeId, ompId],
              new Map([[ompId, ompDriver]]),
              pack ? undefined : Effect.succeed(profile),
              pack
                ? undefined
                : Effect.sync(() => ({
                    ...profile,
                    root: only === "scoped read-only root" ? `${root}/owned` : root,
                    ...(worktreeRoot ? { readOnlyRoot: root, worktreeRoot } : {}),
                    ...(readOnlyDisabled ? { readOnlyDisabled: true as const } : {}),
                    launcher: "/nix/store/test-omp-scoped/bin/omp-scoped",
                    model: astra.model,
                    efforts: ["medium", "high", "xhigh"],
                    ...(worktreeRoot ? { reviewerEfforts: ["low", "high", "xhigh"] } : {}),
                  })),
            ),
            Layer.mock(ProjectService.ProjectService)({
              workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
              getById: (id) =>
                id === targetProject ||
                ((only === "worktree reviews" || only === "scoped read-only root") &&
                  id === projectId)
                  ? Effect.succeedSome({ id, workspaceRoot: root } as never)
                  : projects.some((project) => project.id === id)
                    ? Effect.succeedSome({ id, workspaceRoot: `${root}/${id}` } as never)
                    : Effect.succeedNone,
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            if (testCase.name === "scoped coordinators") {
              const children = projects.map(({ id, paths }) => ({
                childKey: String(id),
                task: "Coordinate",
                role: "coordinator" as const,
                target: { projectId: id },
                isolation: "shared" as const,
                writeScope: { isolation: "shared_workspace" as const, paths },
              }));
              for (const { id, paths } of projects) {
                yield* fs.makeDirectory(`${root}/${id}/.git`, { recursive: true });
                for (const path of paths) {
                  if (path === "Cargo.toml") yield* fs.writeFileString(`${root}/${id}/${path}`, "");
                  else yield* fs.makeDirectory(`${root}/${id}/${path}`, { recursive: true });
                }
              }
              const model = capabilities.providers
                .find((p) => p.providerInstanceId === ompId)
                ?.models.find((m) => m.id === astra.model);
              assert.equal(model?.scopedDelegation?.localOnly, true);
              assert.isUndefined(model?.readOnlyDelegation?.existingWorktree);
              const confined = yield* service.capabilities({
                ...scope,
                toolPolicy: "scoped-coordinator",
                thread: {
                  ...scope.thread!,
                  providerInstanceId: ompId,
                  subagent: true,
                  coordinator: true,
                },
              });
              const reviewer = confined.providers
                .find((p) => p.providerInstanceId === ompId)
                ?.models.find((m) => m.id === astra.model);
              assert.deepEqual(reviewer?.readOnlyDelegation, model?.scopedDelegation);
              assert.deepEqual(model?.readOnlyDelegation, model?.scopedDelegation);
              for (const path of [".git", "../sorter", "missing", "crates/../io"]) {
                const refusal = yield* Effect.flip(
                  service.delegateTask(scope, {
                    task: "Delegate",
                    children: [
                      children[0]!,
                      {
                        ...children[1]!,
                        writeScope: { isolation: "shared_workspace", paths: [path] },
                      },
                    ],
                  }),
                );
                assert.equal(refusal.code, "capability_denied");
              }
              assert.deepEqual(commands, []);
              assert.deepEqual(yield* sql`SELECT task_id FROM core_task`, []);
              yield* service.delegateTask(scope, {
                task: "Delegate",
                children,
                clientRequestId: "paired",
              });
              assert.equal(commands.length, 2);
              for (const [i, command] of commands.entries()) {
                const { commandId, runtimeMode } = command as {
                  commandId: CommandId;
                  runtimeMode: string;
                };
                assert.equal(runtimeMode, "full-access");
                const id = derive.delegatedTaskThread({ commandId });
                yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key=${`launch:${id}`}`;
                const binding = yield* (yield* core).checkDelegatedRuntime(id);
                assert.equal(binding?.projectId, projects[i]!.id);
                assert.equal(binding?.effort, "xhigh");
                assert.equal(binding?.runtimeMode, "full-access");
                assert.equal(binding?.scope?.role, "coordinator");
                assert.deepEqual(
                  binding?.scope?.mounts.map((m) => m.path),
                  projects[i]!.paths,
                );
              }
              return;
            }
            assert.deepEqual(
              capabilities.inheritedOptions,
              "parent" in testCase ? testCase.parent.options : inherited.options,
            );
            if (testCase.name === "worktree reviews") {
              const target = { providerInstanceId: ompId, model: neon };
              const request = {
                task: "Review the dirty checkout",
                role: "reviewer",
                target: { ...target, projectId: targetProject },
                isolation: "existing_worktree",
                worktreePath: checkout,
                writeScope: { isolation: "read_only", paths: [] },
              } as const;
              yield* fs.makeDirectory(checkout);
              yield* fs.makeDirectory(`${root}/unrelated`);
              yield* fs.symlink(checkout, `${root}/alias`);
              const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
              yield* fs.symlink(outside, `${root}/escape`);
              registered.push(outside, `${root}/alias`, `${root}/escape`);
              for (const [worktreePath, reason] of [
                [outside, `is outside the configured read-only root ${root}`],
                [`${root}-other`, `is outside the configured read-only root ${root}`],
                [`${root}/alias`, `resolves to ${checkout}`],
                [`${root}/escape`, `resolves to ${outside}`],
              ] as const) {
                const refusal = yield* Effect.flip(
                  service.delegateTask(scope, { ...request, worktreePath }),
                );
                assert.equal(refusal.code, "capability_denied");
                assert.include(refusal.message, "cannot enforce");
                assert.include(refusal.message, `worktreePath ${worktreePath} ${reason}`);
              }
              const missing = yield* Effect.flip(
                service.delegateTask(scope, { ...request, worktreePath: `${root}/missing` }),
              );
              assert.equal(missing.code, "capability_denied");
              assert.include(missing.message, "cannot enforce this scope.");
              for (const invalid of [
                { worktreePath: undefined },
                { isolation: "shared" },
                { writeScope: undefined },
                { writeScope: { isolation: "shared_workspace", paths: ["."] } },
                { target: { ...target, environmentId: EnvironmentId.make("remote") } },
                { target: { ...target, model: astra.model } },
                { worktreePath: `${root}/unrelated` },
              ] as const) {
                const refusal = yield* Effect.flip(
                  service.delegateTask(scope, { ...request, ...invalid }),
                );
                assert.include(["invalid_request", "capability_denied"], refusal.code);
              }
              assert.deepEqual(commands, []);
              assert.deepEqual(yield* sql`SELECT task_id FROM core_task`, []);
              const sink = yield* core;
              for (const route of ["cross-project", "explicit", "inherited"]) {
                parentWorktree = route === "inherited" ? checkout : null;
                const input = {
                  ...request,
                  clientRequestId: `worktree-review-${route}`,
                  ...(route === "cross-project" ? {} : { target }),
                  ...(route === "inherited"
                    ? { isolation: undefined, worktreePath: undefined }
                    : {}),
                };
                yield* service.delegateTask(scope, input);
                const command = commands.pop() as Extract<
                  OrchestrationV2ServerCommand,
                  { type: "delegated_task.request" }
                >;
                assert.deepEqual(command.workspaceStrategy, {
                  type: "existing_worktree",
                  worktreePath: checkout,
                });
                const id = derive.delegatedTaskThread({ commandId: command.commandId });
                yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key=${`launch:${id}`}`;
                assert.deepInclude(yield* sink.checkDelegatedRuntime(id), {
                  projectId: route === "cross-project" ? targetProject : projectId,
                  worktreeProjectRoot: root,
                  cwd: checkout,
                });
                if (route !== "inherited") {
                  yield* sink.accepted(id, input);
                  assert.include(
                    String(yield* Effect.flip(sink.accepted(id, { ...input, worktreePath: root }))),
                    "IDEMPOTENCY_CONFLICT",
                  );
                }
              }
              return;
            }
            if (testCase.name === "scoped read-only root") {
              yield* fs.makeDirectory(`${root}/owned`, { recursive: true });
              yield* fs.makeDirectory(checkout, { recursive: true });
              yield* fs.makeDirectory(`${root}/.git`, { recursive: true });
              yield* fs.makeDirectory(`${root}/src`, { recursive: true });
              const model = capabilities.providers
                .find((p) => p.providerInstanceId === ompId)
                ?.models.find((m) => m.id === astra.model);
              assert.deepEqual(model?.readOnlyDelegation, {
                localOnly: true,
                existingWorktree: true,
                efforts: ["low", "high", "xhigh"],
                defaultEffort: "high",
              });
              assert.deepEqual(model?.scopedDelegation, {
                localOnly: true,
                efforts: ["medium", "high", "xhigh"],
                defaultEffort: "high",
              });
              const confined = yield* service.capabilities({
                ...scope,
                toolPolicy: "scoped-coordinator",
                thread: {
                  ...scope.thread!,
                  providerInstanceId: ompId,
                  subagent: true,
                  coordinator: true,
                },
              });
              const reviewer = confined.providers
                .find((p) => p.providerInstanceId === ompId)
                ?.models.find((m) => m.id === astra.model);
              assert.isUndefined(reviewer?.readOnlyDelegation?.existingWorktree);
              assert.deepEqual(reviewer?.readOnlyDelegation?.efforts, ["low", "high", "xhigh"]);
              const target = {
                providerInstanceId: ompId,
                model: astra.model,
                options: { thinking: "xhigh" },
              };
              for (const invalid of [
                {
                  role: "implementation" as const,
                  writeScope: { isolation: "shared_workspace" as const, paths: ["src"] },
                },
                {
                  role: "coordinator" as const,
                  writeScope: { isolation: "shared_workspace" as const, paths: ["src"] },
                },
                {
                  role: "reviewer" as const,
                  writeScope: { isolation: "read_only" as const, paths: ["src"] },
                },
              ]) {
                const refusal = yield* Effect.flip(
                  service.delegateTask(scope, {
                    task: "Mutate ancestor root",
                    target: yield* decodeTarget(target),
                    ...invalid,
                  }),
                );
                assert.equal(refusal.code, "capability_denied");
              }
              for (const thinking of ["medium", "max", "persistent"]) {
                const refusal = yield* Effect.flip(
                  service.delegateTask(scope, {
                    task: "Read without write access",
                    role: "research",
                    target: yield* decodeTarget({ ...target, options: { thinking } }),
                    writeScope: { isolation: "read_only", paths: [] },
                  }),
                );
                assert.equal(refusal.code, "capability_denied");
              }
              assert.deepEqual(commands, []);
              const sink = yield* core;
              yield* service.delegateTask(scope, {
                clientRequestId: "astra-ancestor-root-review",
                task: "Review ancestor root",
                role: "research",
                target: yield* decodeTarget({ ...target, options: { thinking: "low" } }),
                writeScope: { isolation: "read_only", paths: [] },
              });
              const rootCmd = commands.pop() as Extract<
                OrchestrationV2ServerCommand,
                { type: "delegated_task.request" }
              >;
              const rootChildId = derive.delegatedTaskThread({ commandId: rootCmd.commandId });
              yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key=${`launch:${rootChildId}`}`;
              assert.deepInclude(yield* sink.checkDelegatedRuntime(rootChildId), {
                projectId,
                cwd: root,
                model: astra.model,
                effort: "low",
              });
              yield* service.delegateTask(scope, {
                clientRequestId: "astra-worktree-review",
                task: "Review worktree under ancestor root",
                role: "reviewer",
                target: yield* decodeTarget({ model: astra.model, providerInstanceId: ompId }),
                isolation: "existing_worktree",
                worktreePath: checkout,
                writeScope: { isolation: "read_only", paths: [] },
              });
              const wtCmd = commands.pop() as Extract<
                OrchestrationV2ServerCommand,
                { type: "delegated_task.request" }
              >;
              assert.deepEqual(wtCmd.workspaceStrategy, {
                type: "existing_worktree",
                worktreePath: checkout,
              });
              const wtChildId = derive.delegatedTaskThread({ commandId: wtCmd.commandId });
              yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key=${`launch:${wtChildId}`}`;
              assert.deepInclude(yield* sink.checkDelegatedRuntime(wtChildId), {
                projectId,
                worktreeProjectRoot: root,
                cwd: checkout,
                model: astra.model,
                effort: "high",
              });
              const linked = `${worktreeRoot}/linked`;
              yield* fs.makeDirectory(linked);
              const privateReview = {
                task: "Review registered private worktree",
                role: "reviewer",
                target: yield* decodeTarget(target),
                isolation: "existing_worktree",
                worktreePath: linked,
                writeScope: { isolation: "read_only", paths: [] },
              } as const;
              const unregistered = yield* Effect.flip(service.delegateTask(scope, privateReview));
              assert.equal(unregistered.code, "invalid_request");
              registered.push(linked);
              yield* service.delegateTask(scope, {
                ...privateReview,
                clientRequestId: "astra-private-worktree",
              });
              const privateCmd = commands.pop() as Extract<
                OrchestrationV2ServerCommand,
                { type: "delegated_task.request" }
              >;
              const privateId = derive.delegatedTaskThread({ commandId: privateCmd.commandId });
              yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key=${`launch:${privateId}`}`;
              assert.deepInclude(yield* sink.checkDelegatedRuntime(privateId), {
                cwd: linked,
                worktreeProjectRoot: root,
                model: astra.model,
                effort: "xhigh",
                scope: { role: "reviewer", mounts: [] },
              });
              readOnlyDisabled = true;
              const mutableOnly = (yield* service.capabilities(scope)).providers
                .find((p) => p.providerInstanceId === ompId)
                ?.models.find((m) => m.id === astra.model);
              assert.isUndefined(mutableOnly?.readOnlyDelegation);
              assert.deepEqual(mutableOnly?.scopedDelegation, model?.scopedDelegation);
              const denied = yield* Effect.flip(service.delegateTask(scope, privateReview));
              assert.equal(denied.code, "capability_denied");
              return;
            }
            if (testCase.name === "partial override") {
              const restricted = { isolation: "shared_workspace", paths: ["pkg/a"] } as const;
              const whole = { isolation: "shared_workspace", paths: ["."] } as const;
              const first = { childKey: "first", task: "First", writeScope: whole };
              for (const input of [
                { writeScope: restricted },
                { writeScope: { isolation: "read_only", paths: [] } },
                { isolation: "worktree", writeScope: { isolation: "worktree", paths: ["src"] } },
                { writeScope: restricted, target: { environmentId: EnvironmentId.make("remote") } },
                { writeScope: restricted, children: [first] },
                {
                  children: [first, { childKey: "second", task: "Second", writeScope: restricted }],
                },
              ] as const) {
                const refusal = yield* service
                  .delegateTask(scope, {
                    task: "Inspect the change.",
                    ...input,
                  })
                  .pipe(Effect.flip);
                assert.equal(refusal.code, "capability_denied");
                assert.include(refusal.message, "cannot enforce");
              }
              assert.deepEqual(commands, []);
              assert.deepEqual(yield* sql`SELECT task_id FROM core_task`, []);
              const target = { providerInstanceId: ompId, model: neon, projectId: targetProject };
              const readOnly = { isolation: "read_only", paths: [] } as const;
              const neonModel = capabilities.providers
                .find((p) => p.providerInstanceId === ompId)
                ?.models.find((m) => m.id === neon);
              assert.isDefined(neonModel);
              assert.isUndefined(neonModel.scopedDelegation);
              assert.deepEqual(neonModel.readOnlyDelegation, {
                localOnly: true,
                existingWorktree: true,
                efforts: ["low", "high", "xhigh"],
                defaultEffort: "high",
              });
              // Medium is an interactive option, not an isolated reviewer grant.
              for (const search of [
                "neon-4",
                "neon-4 high",
                "gemini-neon-4 high",
                "Neon-4 Extra",
                "gemini-neon-4 extra",
                "ohmypi neon-4 xhigh",
                "neon-4 medium",
              ]) {
                const result = yield* service.capabilities(scope, { search });
                assert.deepEqual(
                  result.providers.flatMap((p) => p.models),
                  [neonModel],
                );
              }
              for (const search of ["neon-5", "other-neon-4", "neon-4 max"]) {
                const result = yield* service.capabilities(scope, { search });
                assert.deepEqual(
                  result.providers.flatMap((p) => p.models),
                  [],
                );
              }
              for (const invalid of [
                { writeScope: { ...readOnly, paths: ["src"] } },
                { target: { ...target, options: [{ id: "thinking", value: "medium" }] } },
                { target: { ...target, environmentId: EnvironmentId.make("remote") } },
                { target: { ...target, model: sol } },
                { isolation: "worktree" },
                { children: [first] },
              ] as const) {
                const refusal = yield* Effect.flip(
                  service.delegateTask(scope, {
                    task: "Inspect",
                    target,
                    writeScope: readOnly,
                    ...invalid,
                  }),
                );
                assert.equal(refusal.code, "capability_denied");
              }
              assert.deepEqual(yield* sql`SELECT task_id FROM core_task`, []);
              const denied = yield* Effect.flip(
                service.delegateTask(scope, {
                  task: "Review the change.",
                  target: yield* decodeTarget({ options: { reasoningEffort: "max" } }),
                }),
              );
              assert.equal(denied.message, "AUTHORIZATION_REQUIRED");
              assert.deepEqual(commands, []);
              disabledAtDispatch = true;
              const refused = yield* Effect.flip(
                service.delegateTask(scope, {
                  task: "Review the change.",
                  target: yield* decodeTarget(testCase.target),
                  clientRequestId: "disabled-at-dispatch",
                }),
              );
              disabledAtDispatch = false;
              assert.include(refused.message, "disabled");
              assert.deepEqual((yield* (yield* core).ledger.blockers(parentThreadId)).work, []);
              for (const [role, effort, model] of [
                ["research", "high", neon],
                ["review", "high", "neon-4"],
                ["reviewer", "xhigh", "gemini-neon-4"],
              ] as const) {
                const options = role === "research" ? {} : { options: { thinking: effort } };
                const expectedRuntimeMode = role === "review" ? "approval-required" : "full-access";
                yield* service.delegateTask(scope, {
                  clientRequestId: `local-neon-${role}`,
                  task: "Inspect",
                  role,
                  target: yield* decodeTarget({ ...target, model, ...options }),
                  writeScope: readOnly,
                  ...(role === "review" ? { runtimeMode: "approval-required" as const } : {}),
                });
                const command = commands.pop() as Extract<
                  OrchestrationV2ServerCommand,
                  { type: "delegated_task.request" }
                >;
                assert.deepInclude(command, {
                  projectId: targetProject,
                  runtimeMode: expectedRuntimeMode,
                  modelSelection: {
                    instanceId: ompId,
                    model: neon,
                    options: [{ id: "thinking", value: effort }],
                  },
                });
                const id = derive.delegatedTaskThread({ commandId: command.commandId });
                const sink = yield* core;
                assert.include(
                  String(yield* Effect.flip(sink.checkDelegatedRuntime(id))),
                  "WRITE_SCOPE_UNSUPPORTED",
                );
                yield* sql`UPDATE core_outbox SET state='acknowledged' WHERE action_key=${`launch:${id}`}`;
                assert.deepInclude(yield* sink.checkDelegatedRuntime(id), {
                  threadId: id,
                  projectId: targetProject,
                  cwd: root,
                  launcher: profile.launcher,
                  effort,
                  runtimeMode: expectedRuntimeMode,
                });
                if (role === "research") {
                  yield* sql`UPDATE core_work_item SET write_scope_json=${JSON.stringify(whole)} WHERE active_task_id=${id}`;
                } else {
                  yield* sql`UPDATE core_outbox SET payload_json=json_set(payload_json,'$.worker.cwd','/other') WHERE action_key=${`launch:${id}`}`;
                }
                assert.include(
                  String(yield* Effect.flip(sink.checkDelegatedRuntime(id))),
                  "WRITE_SCOPE_UNSUPPORTED",
                );
              }
            }
            const delegation = {
              task: "Review the change.",
              target: yield* decodeTarget(testCase.target),
              mode: "async",
              clientRequestId: testCase.name,
              ...(testCase.name === "partial override"
                ? { writeScope: { isolation: "shared_workspace" as const, paths: ["."] } }
                : {}),
            } as const;
            if ("reviewer" in testCase) {
              const ledger = (yield* core).ledger;
              const request = {
                ...delegation,
                role: "reviewer",
                writeScope: { isolation: "read_only", paths: [] },
                runtimeMode: "approval-required",
                interactionMode: "plan",
              } as const;
              const nested = { ...scope, thread: { ...scope.thread!, subagent: true } };
              assert.equal(
                (yield* Effect.flip(service.delegateTask(nested, request))).message,
                "DELEGATION_DENIED",
              );
              assert.isUndefined(yield* ledger.task(parentThreadId));
              const refusal = yield* service.delegateTask(scope, request).pipe(Effect.flip);
              assert.equal(refusal.code, "capability_denied");
              assert.include(refusal.message, "cannot enforce");
              assert.deepEqual(commands, []);
              assert.isUndefined(yield* ledger.task(parentThreadId));
              return;
            }
            yield* service.delegateTask(scope, delegation);
            const launched = commands[0] as { modelSelection: unknown; commandId: CommandId };
            assert.deepEqual(launched.modelSelection, testCase.expected, testCase.name);
            if ("ledgerEffort" in testCase) {
              const id = derive.delegatedTaskThread({ commandId: launched.commandId });
              assert.deepEqual(yield* sql`SELECT effort_level FROM core_task WHERE task_id=${id}`, [
                { effort_level: testCase.ledgerEffort },
              ]);
              if ("commissioned" in testCase) {
                assert.deepEqual(
                  yield* sql`SELECT json_extract(payload_json, '$.input.effort') AS effort
                    FROM core_event WHERE event_id=${`prediction:${id}`}`,
                  [{ effort: testCase.ledgerEffort }],
                );
              }
            }
          }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
        }
      }).pipe(
        Effect.provide(
          EventSink.layer.pipe(
            Layer.provide(EventStore.layer),
            Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
            Layer.provideMerge(SqlitePersistence.layerMemory),
            Layer.provide(native),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
        Effect.provideService(HostProcess.Environment, {
          ...HostProcess.Environment.defaultValue(),
          CANICODE_POLICY_PACK: pack,
        }),
      );
  }

  it.effect(
    "admits isolated coordinators atomically on two registered projects",
    delegatedOptions(undefined, "scoped coordinators"),
  );

  it.effect(
    "binds read-only delegates to a selected project worktree or the parent's checkout",
    delegatedOptions(undefined, "worktree reviews"),
  );

  it.effect(
    "allows scoped read-only reviewers across readOnlyRoot and existing worktrees while confining writes",
    delegatedOptions(undefined, "scoped read-only root"),
  );

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    delegatedOptions(),
  );
  const deployment = HostProcess.Environment.defaultValue().CANICODE_TEST_POLICY;
  it.live.skipIf(!deployment)(
    "P1-03 delegated effort uses the authenticated parent selection and review requires isolation",
    delegatedOptions(deployment),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined,
      ) => {
        const commands: Array<unknown> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: agentId,
          model: "default",
          status: "running",
          result: null,
        };
        const parent = () =>
          parentProjection(commands.length > 0 ? [task] : [], {
            instanceId: agentId,
            model: "default",
            ...(held === undefined ? {} : { options: held }),
          });
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? { ...parent(), thread: { ...parent().thread, runtimeMode } }
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: agentId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "default",
              }),
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        role: "mode",
                        options: [
                          { id: "ask", label: "Ask" },
                          { id: "yolo", label: "YOLO" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([agentId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const outcome = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      };

      const refused = yield* delegateFrom("approval-required", undefined);
      assert.isTrue(Exit.isFailure(refused.outcome));
      assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
      assert.lengthOf(refused.commands, 0);

      // A parent already running in that mode hands it on; a full-access parent may pick it.
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access", undefined),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome), JSON.stringify(allowed.outcome));
        assert.deepEqual(
          (allowed.commands[0] as { modelSelection: { options: unknown } }).modelSelection.options,
          mode,
        );
      }
    }),
  );

  describe("resolveRuntimeMode", () => {
    const limitedProvider = {
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "test-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(
          yield* resolveRuntimeMode("full-access", "inherit", limitedProvider),
          "full-access",
        );
        assert.equal(
          yield* resolveRuntimeMode("auto", undefined, limitedProvider),
          "approval-required",
        );
      }),
    );
  });
});

describe("OrchestratorMcpService thread lookup", () => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
    linkedEnvironments: false,
  };
  const service = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    sent: Ref.Ref<number>,
    overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
    project?: {
      readonly id: ProjectId;
      readonly updatedAt: string;
      readonly workspaceRoot: string;
    },
    driver: "ohmypi" | "codex" = "ohmypi",
  ) =>
    layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
            sendToThread: () => Ref.update(sent, (count) => count + 1).pipe(Effect.as({} as never)),
            ...overrides,
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
            get: () => Effect.succeed({ driver } as never),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              project?.id === id ? Effect.succeedSome(project as never) : Effect.succeedNone,
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );

  it.effect("counts blocking operator cards without exposing them", () =>
    Effect.gen(function* () {
      const runId = RunId.make("run:operator-wait");
      const queuedRunId = RunId.make("run:queued-behind-operator-wait");
      const shell = liveThreadShell(bareId, { activeRunId: runId });
      const sent = yield* Ref.make(0);
      const now = yield* DateTime.now;
      const running: OrchestrationV2ThreadProjection["runs"][number] = {
        id: runId,
        threadId: bareId,
        ordinal: 3,
        providerInstanceId: shell.providerInstanceId,
        modelSelection: shell.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:operator-wait"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const queued = {
        ...running,
        id: queuedRunId,
        ordinal: 2,
        status: "queued",
        startedAt: null,
      } as const;
      const turnItemId = TurnItemId.make("item:private-card");
      const sync: OperatorRequestRecord = {
        requestId: "private-card",
        kind: "custom",
        privilege: "user",
        title: "Private card title",
        reason: "Private card reason",
        waitPolicy: { mode: "sync" },
        status: "pending",
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
        expiresAt: DateTime.formatIso(DateTime.add(now, { seconds: 1 })),
      };
      let request = sync;
      let cardRunId: RunId | null = null;
      const card = (): Extract<OrchestrationV2TurnItem, { type: "operator_request" }> => ({
        type: "operator_request",
        request,
        title: request.title,
        id: request.turnItemId ?? turnItemId,
        threadId: bareId,
        runId: cardRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: request.status === "submitted" ? "completed" : "waiting",
        startedAt: now,
        completedAt: request.status === "submitted" ? now : null,
        updatedAt: now,
      });
      yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = () => mcp.readThread(client, { threadId: bareId, limit: 1, runLimit: 1 });
        const wait = (id = runId) =>
          mcp.waitForThread(client, { threadId: bareId, runId: id, timeoutMs: 15_000 });
        const blocking = yield* read();
        assert.equal(blocking.thread.pendingRequestCount, 1);
        assert.notMatch(JSON.stringify(blocking), /private-card|Private card/);
        const latest = yield* mcp.waitForThread(client, { threadId: bareId, timeoutMs: 15_000 });
        assert.isTrue(latest.timedOut);
        assert.notProperty(latest, "needsInput");
        const runless = yield* wait();
        assert.isTrue(runless.timedOut);
        assert.isFalse(runless.needsInput);
        assert.isFalse((yield* wait(queuedRunId)).needsInput);

        cardRunId = runId;
        const bound = yield* wait();
        assert.isTrue(bound.needsInput);
        assert.notMatch(JSON.stringify(bound), /private-card|Private card/);
        // The later-created run was reordered ahead of the exact run being watched.
        const blockedInQueue = yield* wait(queuedRunId);
        assert.include(blockedInQueue, { runId: queuedRunId, needsInput: true });
        assert.notMatch(JSON.stringify(blockedInQueue), /private-card|Private card/);

        request = { ...sync, waitPolicy: { mode: "async" } };
        assert.equal((yield* read()).thread.pendingRequestCount, 0, "async");
        assert.isFalse((yield* wait()).needsInput, "async");
        const published = yield* Deferred.make<void>();
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sync-request-" });
        request = sync;
        const requests = yield* makeOperatorRequests({
          stateDir,
          projection: {
            listOperatorRequests: (lookup) =>
              Effect.sync(() => {
                const current = card();
                return (lookup.requestId === undefined || lookup.requestId === request.requestId) &&
                  (lookup.turnItemId === undefined || lookup.turnItemId === current.id)
                  ? [current]
                  : [];
              }),
          },
          orchestrator: {
            dispatch: (command) =>
              Effect.gen(function* () {
                assert.equal(command.type, "operator_request.record");
                if (command.type !== "operator_request.record")
                  return yield* Effect.die("expected operator request command");
                request = command.request;
                if (request.requestId === "new-card") yield* Deferred.succeed(published, undefined);
                return { sequence: 1, storedEvents: [] };
              }),
          },
        });
        assert.equal((yield* read()).thread.pendingRequestCount, 0, "orphan demoted at startup");

        request = { ...sync, requestId: "another-card", waitPolicy: { mode: "async" } };
        const waiting = yield* requests
          .create({
            requestId: "new-card",
            threadId: bareId,
            title: sync.title,
            kind: sync.kind,
            privilege: sync.privilege,
            waitPolicy: sync.waitPolicy,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(published);
        const live = yield* read();
        assert.equal(live.thread.pendingRequestCount, 1);
        yield* Fiber.interrupt(waiting);
        assert.equal((yield* read()).thread.pendingRequestCount, 0, "demoted on disconnect");
        request = { ...sync, status: "submitted" };
        assert.equal((yield* read()).thread.pendingRequestCount, 0, "resolved");

        request = sync;
        yield* TestClock.adjust("1 second");
        assert.equal((yield* read()).thread.pendingRequestCount, 0, "expired before cleanup");
        assert.isFalse((yield* wait()).needsInput, "expired before cleanup");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            service([shell], sent, {
              waitForThread: ({ runId }) =>
                Effect.succeed({
                  threadId: bareId,
                  run: runId === queuedRunId ? queued : running,
                  timedOut: true,
                }),
              getProjectThreadRecords: (_input, fields) =>
                Effect.succeed({
                  ...idleThreadProjection(shell),
                  runs: fields.some((field) => field === "runs") ? [running, queued] : [],
                  turnItems: fields.some((field) => field === "turnItems") ? [card()] : [],
                }),
              getRunCount: () => Effect.succeed(1),
              getTimelinePage: () =>
                Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
            }),
          ),
        ),
      );
    }),
  );

  it.effect.each(["ohmypi", "codex"] as const)(
    "only dispatches Paperclip continuations with a matching send admission and driver (%s)",
    (driver) =>
      Effect.gen(function* () {
        const workspaceRoot = process.cwd();
        const primary = {
          instanceId: ProviderInstanceId.make("ohmypi"),
          model: "openai-codex/gpt-6.3-astra",
          options: [{ id: "thinking", value: "medium" }],
        };
        const launched = liveThreadShell(ThreadId.make(`mcp:${bareId}`));
        const target = {
          ...launched,
          modelSelection: primary,
          providerInstanceId: primary.instanceId,
          paperclipPolicy: {
            rootThreadId: launched.id,
            projectId: launched.projectId,
            projectUpdatedAt: "revision",
            workspaceRoot,
            primary,
          },
        };
        const admission = {
          action: "send" as const,
          threadId: target.id,
          projectId: target.projectId,
          projectUpdatedAt: "revision",
          workspaceRoot,
          expiresAt: 123,
          requestId: "send-1",
          primary: {
            providerInstanceId: primary.instanceId,
            model: primary.model,
            options: primary.options,
          },
        };
        const sent = yield* Ref.make(0);
        const commands: CommandId[] = [];
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const input = { threadId: target.id, message: "Continue", mode: "queue" as const };
          for (const paperclipAdmission of [
            undefined,
            { ...admission, threadId: bareId },
            { ...admission, action: "start" as const },
            { ...admission, workspaceRoot: "/wrong-checkout" },
            {
              ...admission,
              primary: { ...admission.primary, options: [{ id: "thinking", value: "high" }] },
            },
          ]) {
            const error = yield* mcp
              .sendToThread(
                paperclipAdmission === undefined ? client : { ...client, paperclipAdmission },
                input,
              )
              .pipe(Effect.flip);
            assert.equal(error.code, "capability_denied");
          }
          assert.lengthOf(commands, 0);
          if (driver === "codex") {
            const error = yield* mcp
              .sendToThread({ ...client, paperclipAdmission: admission }, input)
              .pipe(Effect.flip);
            assert.equal(error.code, "capability_denied");
            assert.lengthOf(commands, 0);
            return;
          }
          const result = yield* mcp.sendToThread(
            { ...client, paperclipAdmission: admission },
            input,
          );
          const replay = yield* mcp.sendToThread(
            { ...client, requestNamespace: "fresh-cli-session", paperclipAdmission: admission },
            input,
          );
          assert.equal(result.runId, RunId.make("run:paperclip-continued"));
          assert.include(replay, {
            runId: RunId.make("run:paperclip-steered"),
            originalRunId: result.runId,
            status: "running",
            delivery: "steered",
          });
          const prunedReplay = yield* mcp.sendToThread(
            { ...client, requestNamespace: "after-pruning", paperclipAdmission: admission },
            input,
          );
          assert.include(prunedReplay, {
            runId: replay.runId,
            originalRunIdPruned: true,
            delivery: "steered",
          });
          assert.notProperty(prunedReplay, "originalRunId");
          assert.deepEqual(commands, [commands[0], commands[0], commands[0]]);
        }).pipe(
          Effect.provide(
            service(
              [target],
              sent,
              {
                getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
                sendToThread: (input) => {
                  commands.push(input.commandId);
                  if (commands.length > 1) {
                    return Effect.succeed({
                      run: { id: RunId.make("run:paperclip-steered"), status: "running" },
                      ...(commands.length === 2
                        ? { originalRunId: RunId.make("run:paperclip-continued") }
                        : { originalRunIdPruned: true }),
                      delivery: "steered",
                    } as never);
                  }
                  return Effect.succeed({
                    run: { id: RunId.make("run:paperclip-continued"), status: "queued" },
                    delivery: "queued",
                  } as never);
                },
              },
              { id: target.projectId, updatedAt: "revision", workspaceRoot },
              driver,
            ),
          ),
        );
      }),
  );

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* mcp
          .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unauthorized target access"),
          }),
        ),
      );
    }),
  );
});

describe("OrchestratorMcpService thread list", () => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (
    id: string,
    projectId: string,
    snoozed: boolean,
    waiting = false,
    pinned = false,
  ) => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed" as const,
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    pinnedAt: pinned ? DateTime.makeUnsafe("2026-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent" as const,
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command" as const, awaited: true as const },
        ]
      : [],
  });
  const shells = [
    shell("thread:a-snoozed", "project:a", true),
    {
      ...shell("thread:a-awake", "project:a", false),
      title: "Re\u0301sume\u0301 parser fix",
    },
    shell("thread:b-snoozed", "project:b", true, true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
    {
      ...shell("thread:c-settled", "project:c", false),
      settledOverride: "settled" as const,
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    {
      ...shell("thread:c-awaiting-command", "project:c", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
  ];
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          listProjectThreads: (input) =>
            Effect.succeed(
              shells.filter(
                (thread) => input.projectId === undefined || thread.projectId === input.projectId,
              ),
            ),
          listActiveShellIndex: () =>
            Effect.succeed(
              shells.map((thread) => ({
                ...thread,
                mayBeLive: isLiveSubagentShell(thread),
                hasRemoteTasks: false,
              })),
            ),
          getShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
            shellRequests.push(threadIds);
            return Effect.succeed({
              threads: shells.filter((thread) => threadIds.includes(thread.id)),
            } as never);
          },
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            shells.some((thread) => thread.projectId === id)
              ? Effect.succeedSome({
                  id,
                  title: id,
                  workspaceRoot: `/projects/${id}`,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.threadId, thread.projectId]),
        [
          ["thread:a-snoozed", "project:a"],
          ["thread:b-snoozed", "project:b"],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.pinned),
        [false, true],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.blockedOnThreadWait, thread.pendingBackgroundTasks]),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-snoozed"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-snoozed")]]);
    }).pipe(Effect.provide(service)),
  );
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const liveAdapter = (
    cwd: string,
    finishFirstRun: Deferred.Deferred<Effect.Effect<void>>,
  ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const runOrdinals = new Map<ProviderTurnId, number>();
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
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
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
              const providerTurn = {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running" as const,
                startedAt: now,
                completedAt: null,
              };
              runOrdinals.set(providerTurn.id, turn.runOrdinal);
              yield* Queue.offer(events, { type: "provider_turn.updated", driver, providerTurn });
              if (turn.providerThread.appThreadId === threadId) {
                yield* Deferred.succeed(
                  finishFirstRun,
                  Queue.offer(events, {
                    type: "turn.terminal",
                    driver,
                    providerThreadId: providerTurn.providerThreadId,
                    providerTurnId: providerTurn.id,
                    runOrdinal: turn.runOrdinal,
                    status: "completed",
                    failure: null,
                    threadDisposition: "reusable",
                  }).pipe(Effect.asVoid),
                );
              }
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: ({ providerThread, providerTurnId }) =>
            Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: providerThread.id,
              providerTurnId,
              runOrdinal: runOrdinals.get(providerTurnId)!,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
            }).pipe(Effect.asVoid),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect.each([
    {
      name: "stops a running turn with a queued message and its delegate",
      scoped: false,
    },
    {
      name: "settles run A's delegate and leaves run B and its renewed watch active",
      scoped: true,
    },
  ])("t3_thread_interrupt $name", ({ scoped }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-stop");
      const finishFirstRun = yield* Deferred.make<Effect.Effect<void>>();
      const layerAdapters = ProviderAdapterRegistry.layerSingle(liveAdapter(cwd, finishFirstRun));
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
        { name: "mcp-thread-stop" },
        layerAdapters,
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerThreads = ThreadManagementService.layer.pipe(
        Layer.provideMerge(layerOrchestrator),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );
      const layerTest = layerOrchestratorService.pipe(
        Layer.provideMerge(layerThreads),
        Layer.provideMerge(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
        ),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerAdapters,
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (text: string, type: "start_immediately" | "queue_after_active") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${text}`),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type },
            createdBy: "user",
            creationSource: "web",
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-stop"),
          title: "Stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* send("work", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(running);
        if (!scoped) yield* send("later", "queue_after_active");
        const before = yield* orchestrator.getThreadProjection(threadId);
        const runningRun = before.runs.find((run) => run.status === "running")!;
        let laterRunId: RunId | undefined;
        // A task the thread delegated, running when the thread is stopped.
        const childRunning = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId !== threadId &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId: threadId,
          parentRunId: runningRun.id,
          parentNodeId: runningRun.rootNodeId!,
          task: "child work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
          .childThreadId!;

        if (scoped) {
          const watch = (number: number, ownerRunId: RunId, until?: "merged") =>
            orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`watch:${number}:${ownerRunId}`),
              threadId,
              host: "github.com",
              repository: "pingdotgg/t3code",
              number,
              watching: true,
              ownerRunId,
              ...(until === undefined ? {} : { until }),
              link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
            });
          yield* watch(1, runningRun.id);
          yield* watch(2, runningRun.id);
          const oldWatch = (yield* orchestrator.getThreadProjection(
            threadId,
          )).thread.pullRequests!.find((link) => link.number === 1)!.watch!;
          const firstCompleted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === runningRun.id &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Deferred.await(finishFirstRun).pipe(Effect.flatten);
          yield* Fiber.join(firstCompleted);
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* send("later", "queue_after_active");
          const queued = yield* orchestrator.getThreadProjection(threadId);
          const later = queued.runs.find((run) => run.id !== runningRun.id)!;
          laterRunId = later.id;
          const now = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make("event:later-started"),
            type: "run.updated",
            threadId,
            runId: later.id,
            occurredAt: now,
            payload: { ...later, status: "running", startedAt: now },
          });
          yield* watch(1, laterRunId, "merged");
          const staleSync = yield* Effect.exit(
            orchestrator.dispatch({
              type: "thread.pull-request-watch.sync",
              commandId: CommandId.make("watch:stale-sync"),
              threadId,
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 1,
              startedAt: oldWatch.startedAt,
              watch: null,
              endedWatch: oldWatch,
            }),
          );
          assert.isTrue(Exit.isFailure(staleSync));
        }
        const stopped = yield* service.interruptThread(client, {
          threadId,
          ...(scoped ? { runId: runningRun.id } : { stop: true }),
          clientRequestId: "stop",
          reason: "Make room",
        });
        assert.deepEqual(stopped, {
          threadId,
          runId: runningRun.id,
          status: scoped ? "completed" : "interrupt_requested",
        });
        if (scoped) {
          const lateWatch = yield* Effect.exit(
            orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make("late-watch:stopped-owner"),
              threadId,
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 3,
              watching: true,
              ownerRunId: runningRun.id,
              link: { url: "https://github.com/pingdotgg/t3code/pull/3", source: "agent" },
            }),
          );
          assert.isTrue(Exit.isFailure(lateWatch));
        }
        // An agent's Stop must not read as the user's, on its thread or a task it delegated.
        const interruptMessages = (id: ThreadId) =>
          orchestrator
            .getThreadProjection(id)
            .pipe(
              Effect.map(({ turnItems }) =>
                turnItems.flatMap((item) =>
                  item.type === "run_interrupt_request" ? [item.message] : [],
                ),
              ),
            );
        const reason = "Stopped by an agent: Make room";
        assert.deepEqual(yield* interruptMessages(threadId), [reason]);
        assert.deepEqual(yield* interruptMessages(childThreadId), [reason]);
        if (scoped) {
          const childInterrupted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === childThreadId &&
                event.type === "run.updated" &&
                event.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* worker.drain().pipe(Effect.forkScoped);
          yield* Fiber.join(childInterrupted);
          assert.deepEqual(
            yield* service.waitForThread(client, {
              threadId,
              runId: runningRun.id,
              untilScopedStopSettled: true,
            }),
            {
              threadId,
              runId: runningRun.id,
              status: "interrupted",
              timedOut: false,
              scopedStopSettled: true,
            },
          );
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(after.runs.find((run) => run.id === laterRunId)?.status, "running");
          assert.deepEqual(
            after.thread.pullRequests
              ?.filter((link) => link.watch !== undefined)
              .map(({ number, watch }) => [number, watch?.ownerRunId, watch?.until]),
            [[1, laterRunId, "merged"]],
          );
        }
      }).pipe(Effect.provide(layerTest));
    }),
  );
});
