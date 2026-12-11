import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type Project,
  type RepositoryIdentity,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "./handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FleetixPlacement from "./FleetixPlacement.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly newerRuns: Ref.Ref<number>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of a run queued there behind the later one; once set, the thread settles on it. */
  readonly queuedReply: Ref.Ref<string | null>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  readonly beforeInterrupt: Ref.Ref<Effect.Effect<void>>;
  readonly legacyWait: Ref.Ref<boolean>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly missingRun: Ref.Ref<boolean | "implicit">;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  readonly launchFailure: Ref.Ref<boolean>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    newerRuns: yield* Ref.make(0),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    queuedReply: yield* Ref.make<string | null>(null),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    beforeInterrupt: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    legacyWait: yield* Ref.make(false),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    missingRun: yield* Ref.make<boolean | "implicit">(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launchFailure: yield* Ref.make(false),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const serveBox = (thread: BoxThread) => {
  return servePeer(box, boxToolkitLayer(thread));
};

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread) => {
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: runless
              ? []
              : [
                  runOf(status),
                  ...Array.from({ length: yield* Ref.get(thread.newerRuns) }, (_, index) => ({
                    ...runOf("completed"),
                    id: RunId.make(`run:newer-${index}`),
                    ordinal: index + 2,
                  })),
                  ...(sent.length === 0
                    ? []
                    : [
                        {
                          ...runOf(laterEnded ? "completed" : "running"),
                          id: boxLaterRunId,
                          ordinal: 2,
                        },
                      ]),
                ],
            providerTurns: (model === null
              ? []
              : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
          };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        const missingRun = yield* Ref.get(thread.missingRun);
        if (input.runId === undefined ? missingRun === "implicit" : missingRun === true) {
          return yield* new ThreadManagement.ThreadManagementRunNotFoundError({
            threadId: input.threadId,
            runId: input.runId ?? runId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) return yield* Effect.never;
        const scopedStop = input.untilScopedStopSettled === true;
        const legacyWait = yield* Ref.get(thread.legacyWait);
        const waitForWorkload = input.untilDelegatedWorkSettled === true && !legacyWait;
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // Settled, the thread's answer is the run queued behind it, once there is one.
          const queued =
            Option.isSome(laterDone) &&
            waitForWorkload &&
            (yield* Ref.get(thread.queuedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          const run = {
            id: latest(boxLaterRunId),
            status: Option.isSome(laterDone) ? "completed" : "running",
          } as OrchestrationV2Run;
          return {
            threadId: input.threadId,
            run,
            timedOut: Option.isNone(laterDone),
            ...(Option.isSome(laterDone) && waitForWorkload
              ? {
                  resultRun: queued
                    ? ({ id: latest(boxQueuedRunId), status: "completed" } as OrchestrationV2Run)
                    : run,
                }
              : {}),
            ...(Option.isSome(laterDone) && scopedStop && !legacyWait
              ? { scopedStopSettled: true as const }
              : {}),
          };
        }
        const status = yield* Ref.get(thread.status);
        const done =
          scopedStop &&
          (status === "completed" || status === "interrupted" || status === "cancelled")
            ? Option.some(undefined)
            : yield* Deferred.await(thread.finished).pipe(Effect.timeoutOption(input.timeoutMs));
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          (waitForWorkload || (scopedStop && !legacyWait)) &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
            ...(Option.isSome(settled) && scopedStop ? { scopedStopSettled: true as const } : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        const run = {
          id: later ? boxLaterRunId : runId,
          status: later ? "completed" : yield* Ref.get(thread.status),
        } as OrchestrationV2Run;
        return {
          threadId: input.threadId,
          run,
          timedOut: Option.isNone(done),
          ...(Option.isSome(done) && waitForWorkload ? { resultRun: run } : {}),
          ...(Option.isSome(done) && scopedStop
            ? legacyWait
              ? { resultRun: run }
              : { scopedStopSettled: true as const }
            : {}),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const queued = yield* Ref.get(thread.queuedReply);
        const error = yield* Ref.get(thread.error);
        const laterError = yield* Ref.get(thread.laterError);
        const restart = yield* Ref.get(thread.restart);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: boxLaterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(queued === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:queued-reply"),
                    runId: boxQueuedRunId,
                    text: queued,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const matching = visible
          .filter((entry) => entry.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: id,
            item: {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              ...(type === "error"
                ? { type, failure: { message: text } }
                : {
                    type: "assistant_message" as const,
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  }),
            } as never,
          })),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      Effect.gen(function* () {
        yield* recordStop(input.commandId, "interrupt");
        yield* Ref.getAndSet(thread.beforeInterrupt, Effect.void).pipe(Effect.flatten);
        if (yield* Ref.get(thread.missingRun)) {
          return yield* new ThreadManagement.ThreadManagementRunNotFoundError({
            threadId: input.threadId,
            runId: input.runId ?? runId,
          });
        }
        const status = yield* Ref.get(thread.status);
        if (status === "queued") {
          yield* Ref.set(thread.status, "cancelled");
          return {
            type: "interrupt_requested",
            run: runOf(status),
            dispatch: {
              storedEvents: [{ event: { type: "run.updated", payload: runOf("cancelled") } }],
            },
          } as const as never;
        }
        if (status === "completed" || status === "cancelled") {
          return { type: "already_terminal", run: { ...runOf(status), status } } as const;
        }
        return { type: "interrupt_requested", run: runOf(status) } as const as never;
      }),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                yield* Deferred.succeed(thread.stopStarted, undefined);
                yield* Deferred.await(thread.releaseStop);
              }),
            ),
            Effect.as({ sequence: 0, storedEvents: [] } as never),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) =>
      input.runId === undefined ? recordStop(input.commandId, "delegated-tasks") : Effect.void,
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as(
          (input.mode === "queue"
            ? { run: { id: boxQueuedRunId, status: "queued" }, delivery: "queued" }
            : { run: { id: boxLaterRunId, status: "running" }, delivery: "started" }) as never,
        ),
      ),
  } satisfies Partial<Threads>;
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
    getProjectThreadRecords: ((...args: Parameters<Threads["getProjectThreadRecords"]>) =>
      there(mocked.getProjectThreadRecords(args[0]), (real) =>
        real.getProjectThreadRecords(...args),
      )) as never,
    getThreadRecords: ((...args: Parameters<Threads["getThreadRecords"]>) =>
      there(mocked.getThreadRecords(args[0]), (real) => real.getThreadRecords(...args))) as never,
    getRunCount: (threadId) =>
      there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
    waitForThread: (input) =>
      there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
    getTimelinePage: (threadId, options) =>
      there(mocked.getTimelinePage(threadId, options), (real) =>
        real.getTimelinePage(threadId, options),
      ),
    getMessagesById: (threadId, ids) =>
      there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
    interruptThread: (input) =>
      there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
    dispatch: (command) =>
      there(mocked.dispatch(command), (real) =>
        recordStop(command.commandId, "thread.stop").pipe(
          Effect.when(Effect.succeed(command.type === "thread.stop")),
          Effect.andThen(real.dispatch(command)),
        ),
      ),
    stopDelegatedTasks: (input) =>
      there(mocked.stopDelegatedTasks(input), (real) =>
        mocked.stopDelegatedTasks(input).pipe(Effect.andThen(real.stopDelegatedTasks(input))),
      ),
    sendToThread: (input) => there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Ref.get(thread.launchFailure).pipe(
        Effect.flatMap((failing) =>
          failing
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: new Error("Launch refused by the box"),
                }),
              )
            : Ref.get(thread.runless),
        ),
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.as({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            } as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
  });
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(
      Layer.merge(layerBoxLaunches, Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({})),
    ),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(
      Layer.merge(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([boxClaude]),
        refreshWorkspaceSnapshot: () => Effect.succeed([boxClaude]),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([boxClaude.instanceId]),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
        getById: (id) =>
          Effect.succeed(Option.fromNullishOr(boxProjects.find((project) => project.id === id))),
        // More than a page, so finding the project with this repository pages.
        listPage: ({ cursor, limit }) =>
          Effect.succeed({
            projects: boxProjects.slice(cursor, cursor + limit),
            nextCursor: cursor + limit < boxProjects.length ? cursor + limit : null,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeServices.layer),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  placement: Layer.Layer<FleetixPlacement.FleetixPlacement> | typeof Layer.empty = Layer.empty,
  hooks?: {
    readonly beforeDispatch?: (
      command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    readonly beforeRecoveryScan?: Effect.Effect<void>;
    readonly onPeerStop?: (input: Record<string, unknown>) => void;
  },
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({})),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(placement),
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                  dispatch: (command) =>
                    (hooks?.beforeDispatch?.(command) ?? Effect.void).pipe(
                      Effect.andThen(threads.dispatch(command)),
                    ),
                };
              }),
            ),
          ),
          Layer.provide(
            Layer.effect(
              ProjectionStore.ProjectionStoreV2,
              Effect.gen(function* () {
                const store = yield* ProjectionStore.ProjectionStoreV2;
                return {
                  ...store,
                  getOpenRemoteDelegatedTasks: (hooks?.beforeRecoveryScan ?? Effect.void).pipe(
                    Effect.andThen(store.getOpenRemoteDelegatedTasks),
                  ),
                };
              }),
            ),
          ),
          Layer.provideMerge(
            PeerForwarding.layer.pipe(
              Layer.provide(
                Layer.effect(
                  PeerMcpClient.PeerMcpClient,
                  Effect.gen(function* () {
                    const peer = yield* PeerMcpClient.PeerMcpClient;
                    return PeerMcpClient.PeerMcpClient.of({
                      call: (input) =>
                        Effect.suspend(() => {
                          if (input.tool === "t3_thread_interrupt")
                            hooks?.onPeerStop?.(input.arguments);
                          return peer.call(input);
                        }),
                    });
                  }),
                ),
              ),
            ),
          ),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              // A cold enrichment cache: the project itself reports no identity yet.
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/home/me/app",
                  repositoryIdentity: null,
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: (cwd) =>
                Effect.succeed(
                  cwd === "/home/me/app"
                    ? ({ canonicalKey: "github.com/acme/app" } as RepositoryIdentity)
                    : null,
                ),
            }),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

type Placement = FleetixPlacement.FleetixPlacement["Service"];
type ReleaseClaim = (
  claim: FleetixPlacement.FleetixActiveClaim,
  proof: { readonly confirmedStopped: boolean },
) => Effect.Effect<boolean>;

const placementLayer = ({
  releasePersistedClaim,
  ...placement
}: Omit<Placement, "releasePersistedClaim"> & { releasePersistedClaim: ReleaseClaim }) =>
  Layer.succeed(FleetixPlacement.FleetixPlacement, {
    ...placement,
    releasePersistedClaim: (claim, proof, clearTask) =>
      releasePersistedClaim(claim, proof).pipe(
        Effect.tap((ack) => (ack ? (clearTask ?? Effect.void) : Effect.void)),
      ),
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (nativeFetch: typeof globalThis.fetch) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

it.effect.each(["busy", "launch failed", "completed"] as const)(
  "Fleetix admission for a remote task: %s",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        yield* Ref.set(thread.launchFailure, outcome === "launch failed");
        const boxEnv = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const released = yield* Deferred.make<boolean>();
        const claim = { id: "claim", host: "nomad" as const, holder: "laptop" };
        let acquisitions = 0;
        let runningMarks = 0;
        let forceBusy = outcome === "busy";
        const claimKeys: Array<string> = [];
        const placement = placementLayer({
          enabled: Effect.succeed(true),
          resolveTargetHost: (peer) =>
            Effect.succeed(
              peer.environmentId === box.environmentId ? Option.some("nomad") : Option.none(),
            ),
          resolveProjectKey: () => Effect.succeed("phemus"),
          rankLinks: () => Effect.succeed([]),
          resumeClaim: () => Effect.succeedNone,
          releasePersistedClaim: (_, { confirmedStopped }) =>
            Deferred.succeed(released, confirmedStopped).pipe(Effect.as(true)),
          acquireClaim: ({ targetHost, idempotencyKey }) =>
            forceBusy
              ? Effect.fail(
                  new FleetixPlacement.FleetixPlacementBusyError({
                    targetHost,
                    reason: "busy",
                    message: "No Fleetix capacity on nomad.",
                  }),
                )
              : Effect.acquireRelease(
                  Effect.sync(() => {
                    acquisitions++;
                    claimKeys.push(idempotencyKey);
                    let handedOff = false;
                    const handoff = () => {
                      handedOff = true;
                    };
                    return {
                      handle: Option.some({
                        claim,
                        markRunning: () =>
                          Effect.sync(() => {
                            runningMarks++;
                          }),
                        markPersisted: handoff,
                        detach: handoff,
                        confirmStopped: () => {},
                      }),
                      isHandedOff: () => handedOff,
                    };
                  }),
                  ({ isHandedOff }) =>
                    isHandedOff() ? Effect.void : Deferred.succeed(released, false),
                ).pipe(Effect.map(({ handle }) => handle)),
        });
        const a = yield* makeLaptop(database, offers, undefined, Effect.void, placement);
        yield* linkTo(a.links, boxEnv, "full-access");
        yield* seedParent(a);
        if (outcome !== "completed") {
          const refused = yield* a.call("delegate_task", {
            task: "Run the suite.",
            target: { environmentId: box.environmentId, projectId: boxProject },
            mode: "async",
            clientRequestId: "fleetix-test",
          });
          expect(refused.isError).toBe(true);
          expect(yield* Ref.get(thread.launched)).toBeNull();
          if (outcome === "busy") {
            expect(JSON.stringify(refused.content)).toContain("No Fleetix capacity on nomad");
            expect(yield* Deferred.isDone(released)).toBe(false);
          } else {
            expect(yield* Deferred.await(released)).toBe(false);
          }
          expect(runningMarks).toBe(0);
          return;
        }

        const delegated = yield* delegateToBox(a);
        expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
        expect((yield* delegateToBox(a)).taskId).toBe(delegated.taskId);
        expect(acquisitions).toBe(1);
        expect(yield* Deferred.isDone(released)).toBe(false);
        // Even explicit steer can be converted to a new run at dispatch if the active turn finishes,
        // so every remote-child send must admit capacity before forwarding.
        forceBusy = true;
        const busySteerWhileOpen = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Steer send while open and busy",
          mode: "steer",
        });
        expect(busySteerWhileOpen.isError).toBe(true);
        expect(JSON.stringify(busySteerWhileOpen.content)).toContain(
          "No Fleetix capacity on nomad",
        );
        forceBusy = false;
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "completed" });
        expect(yield* Deferred.await(released)).toBe(true);
        expect(runningMarks).toBe(1);
        // Retrying an already-accepted command after completion must replay without acquiring a fresh claim.
        forceBusy = true;
        expect((yield* delegateToBox(a)).taskId).toBe(delegated.taskId);
        expect(acquisitions).toBe(1);
        // A follow-up send to a completed remote child must be refused when Fleetix is busy before forwarding.
        const busyFollowUp = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Follow up while busy",
        });
        expect(busyFollowUp.isError).toBe(true);
        expect(JSON.stringify(busyFollowUp.content)).toContain("No Fleetix capacity on nomad");
        // Follow-up admission scopes its idempotencyKey by requestNamespace and deduplicates retries.
        forceBusy = false;
        const follow1 = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Follow up after capacity returns",
          clientRequestId: "follow-retry-1",
        });
        expect(follow1.isError, JSON.stringify(follow1.content)).toBe(false);
        const follow2 = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          message: "Follow up after capacity returns",
          clientRequestId: "follow-retry-1",
        });
        expect(follow2.isError, JSON.stringify(follow2.content)).toBe(false);
        expect(acquisitions).toBe(2);
        expect(claimKeys[1]).toContain(encodeURIComponent("follow-retry-1"));
        expect(claimKeys[1]).toMatch(/^followup:[^:]+:/);
        yield* Deferred.succeed(thread.laterFinished, undefined);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "Fleetix admission hands off persisted claims unfenced on local shutdown and resumes renewal across restart",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const boxEnv = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const shutdownAction = yield* Deferred.make<"handoff" | "released">();
        const resumedRelease = yield* Deferred.make<boolean>();
        const resumedIds: Array<string> = [];
        const claim = { id: "claim-restart", host: "nomad" as const, holder: "laptop" };
        const makePlacement = (
          onShutdown: Deferred.Deferred<"handoff" | "released"> | undefined,
          releaseTarget: Deferred.Deferred<boolean> | undefined,
        ) =>
          placementLayer({
            enabled: Effect.succeed(true),
            resolveTargetHost: (peer) =>
              Effect.succeed(
                peer.environmentId === box.environmentId ? Option.some("nomad") : Option.none(),
              ),
            resolveProjectKey: () => Effect.succeed("phemus"),
            rankLinks: () => Effect.succeed([]),
            releasePersistedClaim: (_, { confirmedStopped }) =>
              (releaseTarget
                ? Deferred.succeed(releaseTarget, confirmedStopped)
                : Effect.void
              ).pipe(Effect.as(true)),
            acquireClaim: () =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  let persisted = false;
                  let confirmedStopped = false;
                  return {
                    handle: Option.some({
                      claim,
                      markRunning: () => Effect.void,
                      markPersisted: () => {
                        persisted = true;
                      },
                      detach: () => {},
                      confirmStopped: () => {
                        confirmedStopped = true;
                      },
                    }),
                    state: () => ({ persisted, confirmedStopped }),
                  };
                }),
                ({ state }, exit) => {
                  const { persisted, confirmedStopped } = state();
                  if (persisted && !confirmedStopped && Exit.hasInterrupts(exit)) {
                    return onShutdown ? Deferred.succeed(onShutdown, "handoff") : Effect.void;
                  }
                  return onShutdown
                    ? Deferred.succeed(onShutdown, "released")
                    : releaseTarget
                      ? Deferred.succeed(releaseTarget, confirmedStopped)
                      : Effect.void;
                },
              ).pipe(Effect.map(({ handle }) => handle)),
            resumeClaim: (saved) =>
              Effect.sync(() => {
                resumedIds.push(saved.id);
                return Option.some({
                  claim: saved,
                  markRunning: () => Effect.void,
                  markPersisted: () => {},
                  detach: () => {},
                  confirmStopped: () => {},
                });
              }),
          });

        // Start a remote task, then shut down the coordinator before the remote child finishes.
        const delegated = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeLaptop(
              database,
              offers,
              undefined,
              Effect.void,
              makePlacement(shutdownAction, undefined),
            );
            yield* linkTo(first.links, boxEnv, "full-access");
            yield* seedParent(first);
            return yield* delegateToBox(first);
          }),
        );
        // Shutdown must hand off the persisted live claim without fencing/releasing it.
        expect(yield* Deferred.await(shutdownAction)).toBe("handoff");

        // Restart the coordinator: it must resume the persisted claim and release confirmed-stopped on completion.
        const second = yield* makeLaptop(
          database,
          offers,
          undefined,
          Effect.void,
          makePlacement(undefined, resumedRelease),
        );
        yield* linkTo(second.links, boxEnv, "full-access");
        yield* second.remote.start();
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(second, delegated.taskId)).toMatchObject({ status: "completed" });
        expect(resumedIds).toEqual([claim.id]);
        expect(yield* Deferred.await(resumedRelease)).toBe(true);

        // Across a restart (empty in-memory retry cache), retrying a persisted follow-up send
        // must detect recorded.replayed and detach the duplicate claim scope without releasing it.
        const followClaim = {
          id: "claim-followup-restart",
          host: "nomad" as const,
          holder: "laptop",
        };
        const followShutdown = yield* Deferred.make<"handoff" | "released">();
        const followResumedRelease = yield* Deferred.make<boolean>();
        let detachedReplayHandles = 0;
        const makeFollowPlacement = (
          onShutdown: Deferred.Deferred<"handoff" | "released"> | undefined,
          releaseTarget: Deferred.Deferred<boolean> | undefined,
        ) =>
          placementLayer({
            enabled: Effect.succeed(true),
            resolveTargetHost: (peer) =>
              Effect.succeed(
                peer.environmentId === box.environmentId ? Option.some("nomad") : Option.none(),
              ),
            resolveProjectKey: () => Effect.succeed("phemus"),
            rankLinks: () => Effect.succeed([]),
            releasePersistedClaim: (_, { confirmedStopped }) =>
              (releaseTarget
                ? Deferred.succeed(releaseTarget, confirmedStopped)
                : Effect.void
              ).pipe(Effect.as(true)),
            acquireClaim: () =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  let persisted = false;
                  let detached = false;
                  let confirmedStopped = false;
                  return {
                    handle: Option.some({
                      claim: followClaim,
                      markRunning: () => Effect.void,
                      markPersisted: () => {
                        persisted = true;
                      },
                      detach: () => {
                        detached = true;
                        detachedReplayHandles += 1;
                      },
                      confirmStopped: () => {
                        confirmedStopped = true;
                      },
                    }),
                    state: () => ({ persisted, detached, confirmedStopped }),
                  };
                }),
                ({ state }, exit) => {
                  const { persisted, detached, confirmedStopped } = state();
                  if (detached) return Effect.void;
                  if (persisted && !confirmedStopped && Exit.hasInterrupts(exit)) {
                    return onShutdown ? Deferred.succeed(onShutdown, "handoff") : Effect.void;
                  }
                  return onShutdown
                    ? Deferred.succeed(onShutdown, "released")
                    : releaseTarget
                      ? Deferred.succeed(releaseTarget, confirmedStopped)
                      : Effect.void;
                },
              ).pipe(Effect.map(({ handle }) => handle)),
            resumeClaim: (saved) =>
              Effect.succeedSome({
                claim: saved,
                markRunning: () => Effect.void,
                markPersisted: () => {},
                detach: () => {},
                confirmStopped: () => {},
              }),
          });

        const firstFollowUp = yield* Effect.scoped(
          Effect.gen(function* () {
            const third = yield* makeLaptop(
              database,
              offers,
              undefined,
              Effect.void,
              makeFollowPlacement(followShutdown, undefined),
            );
            yield* linkTo(third.links, boxEnv, "full-access");
            const sent = yield* third.call("t3_thread_send", {
              environmentId: box.environmentId,
              threadId: delegated.remoteChild.threadId,
              message: "Follow-up across restart",
              clientRequestId: "follow-across-restart",
            });
            expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
            return sent.structuredContent as {
              readonly threadId: ThreadId;
              readonly messageId: MessageId;
              readonly runId: RunId;
              readonly taskId: NodeId;
              readonly status: "running";
              readonly delivery: "started";
            };
          }),
        );
        expect(yield* Deferred.await(followShutdown)).toBe("handoff");

        const fourth = yield* makeLaptop(
          database,
          offers,
          undefined,
          Effect.void,
          makeFollowPlacement(undefined, followResumedRelease),
        );
        yield* linkTo(fourth.links, boxEnv, "full-access");
        yield* fourth.remote.start();
        const followUpScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "session:laptop-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "session:laptop-parent",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
        };
        const followUpRequest = {
          threadId: delegated.remoteChild.threadId,
          message: "Follow-up across restart",
          clientRequestId: "follow-across-restart",
        };
        // Even if a post-restart retry fails during forwarding after idempotent claim re-acquisition,
        // it must detach rather than releasing the original follower's live claim.
        const failedRetry = yield* Effect.flip(
          fourth.remote.followUp(
            followUpScope,
            box.environmentId,
            followUpRequest,
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "peer briefly unreachable",
              }),
            ),
          ),
        );
        expect(failedRetry.message).toContain("peer briefly unreachable");
        expect(detachedReplayHandles).toBe(1);
        expect(yield* Deferred.isDone(followResumedRelease)).toBe(false);

        const replayedFollowUp = yield* fourth.remote.followUp(
          followUpScope,
          box.environmentId,
          followUpRequest,
          Effect.succeed({
            threadId: firstFollowUp.threadId,
            messageId: firstFollowUp.messageId,
            runId: firstFollowUp.runId,
            status: firstFollowUp.status,
            delivery: firstFollowUp.delivery,
          }),
        );
        expect(replayedFollowUp.taskId).toBe(firstFollowUp.taskId);
        expect(detachedReplayHandles).toBe(2);
        expect(yield* Deferred.isDone(followResumedRelease)).toBe(false);
        yield* Deferred.succeed(thread.laterFinished, undefined);
        expect(yield* Deferred.await(followResumedRelease)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "Fleetix admission waits for remote terminal state before confirming stop on task_cancel",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const boxEnv = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const persistedReleases: Array<boolean> = [];
        const claim = { id: "claim-cancel-wait", host: "nomad" as const, holder: "laptop" };
        const placement = placementLayer({
          enabled: Effect.succeed(true),
          resolveTargetHost: (peer) =>
            Effect.succeed(
              peer.environmentId === box.environmentId ? Option.some("nomad") : Option.none(),
            ),
          resolveProjectKey: () => Effect.succeed("phemus"),
          rankLinks: () => Effect.succeed([]),
          releasePersistedClaim: (_claim, options) =>
            Effect.sync(() => {
              persistedReleases.push(options.confirmedStopped);
              return true;
            }),
          acquireClaim: () =>
            Effect.succeedSome({
              claim,
              markRunning: () => Effect.void,
              markPersisted: () => {},
              detach: () => {},
              confirmStopped: () => {},
            }),
          resumeClaim: () => Effect.succeedNone,
        });

        const a = yield* makeLaptop(database, offers, undefined, Effect.void, placement);
        yield* linkTo(a.links, boxEnv, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        // Cancel while the remote provider is still running (thread.finished not yet resolved).
        const cancelled = yield* a.call("task_cancel", {
          taskId: delegated.taskId,
          reason: "No longer needed",
        });
        expect(cancelled.isError, JSON.stringify(cancelled.content)).toBe(false);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "cancelled" });
        // Neither immediate persisted release nor follower scope release may confirm stop yet,
        // and the cancelled task must stay open for restart claim renewal until terminal proof.
        expect(persistedReleases).toEqual([]);
        expect(
          (yield* a.projections.getOpenRemoteDelegatedTasks).some(
            (open) => open.taskId === delegated.taskId,
          ),
        ).toBe(true);

        // Once the remote thread actually reaches a terminal state, the follower confirms stop.
        yield* Ref.set(thread.status, "interrupted");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* claimCleared(a, delegated.taskId);
        expect(persistedReleases).toEqual([true]);
        expect(
          (yield* a.projections.getOpenRemoteDelegatedTasks).some(
            (open) => open.taskId === delegated.taskId,
          ),
        ).toBe(false);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "with the beta off here, a task already running there still ends, and no new one starts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refused = yield* a.call("delegate_task", {
          task: "Run the linter on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "lint-on-box",
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          PeerForwarding.linkedEnvironmentsOff.message,
        );
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
        boxClaude.instanceId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      expect(yield* Ref.get(thread.stops)).toEqual(["interrupt"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Repeating task_cancel stays scoped to the same run.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["Working before the provider failed."])(
  "reports the failed remote run's error instead of its earlier reply (%s)",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalSummary: error,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - (read.afterPosition ?? 0);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "stopping the parent stops its task there (run-scoped: %s)",
  (scoped) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const delegated = yield* delegateToBox(a);
        // What the delegated-tasks.stop effect runs once the parent's Stop commits.
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          ...(scoped ? { runId: parentRunId } : {}),
          commandId: CommandId.make("command:stop:laptop-parent"),
          reason: "User stopped",
        });
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "interrupted",
          result: "Stopped with its parent: User stopped",
        });
        // The follower sees it ended here and stops it there.
        yield* Deferred.await(thread.interruptedOnce);
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
        if (scoped) {
          yield* Ref.set(thread.status, "interrupted");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* stoppedThere(a, delegated.taskId);
          expect(yield* Ref.get(thread.stops)).toEqual(["interrupt"]);
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

const claimCleared = (env: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  env.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "subagent.updated" &&
          event.payload.id === taskId &&
          event.payload.result !== null &&
          event.payload.remoteChild?.fleetixClaim === undefined,
      ),
      Stream.runHead,
    );

it.effect.each(
  (
    [
      "revoked",
      "thread gone",
      "run gone",
      "implicit proof run gone",
      "run gone with descendants",
      "direct cancel",
      "terminal",
      "runless",
      "deleted local parent",
      "legacy terminal root",
    ] as const
  ).flatMap((outcome) => [
    { outcome, initial: "disabled placement" },
    { outcome, initial: "no Hub ack" },
  ]),
)("recovers $outcome claim release after $initial", ({ outcome, initial }) =>
  Effect.gen(function* () {
    const disabled = initial === "disabled placement";
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const begin = yield* Deferred.make<void>();
    const attempted = yield* Deferred.make<void>();
    const pending = yield* steppedRetries;
    const ack = yield* Deferred.make<void>();
    const releases = yield* Queue.unbounded<{ id: string; confirmedStopped: boolean }>();
    const gone =
      outcome === "thread gone" || outcome === "run gone" || outcome === "implicit proof run gone";
    const failed =
      outcome === "revoked" ||
      outcome === "deleted local parent" ||
      outcome === "run gone with descendants";
    const confirmedStopped =
      !failed &&
      outcome !== "legacy terminal root" &&
      outcome !== "thread gone" &&
      outcome !== "runless" &&
      outcome !== "run gone" &&
      outcome !== "implicit proof run gone";
    const claim = { id: "claim-recovery", host: "nomad" as const, holder: "laptop" };
    const makePlacement = (recovering: boolean) =>
      placementLayer({
        enabled:
          recovering || !disabled
            ? Effect.succeed(true)
            : Deferred.isDone(begin).pipe(
                Effect.tap((started) =>
                  started ? Deferred.succeed(attempted, undefined) : Effect.void,
                ),
                Effect.map((started) => !started),
              ),
        resolveTargetHost: () => Effect.succeedSome(claim.host),
        resolveProjectKey: () => Effect.succeed("phemus"),
        rankLinks: () => Effect.succeed([]),
        acquireClaim: () =>
          Effect.succeedSome({
            claim,
            markRunning: () => Effect.void,
            markPersisted: () => {},
            detach: () => {},
            confirmStopped: () => {},
          }),
        resumeClaim: () => Effect.die("A pending release must not renew its claim"),
        releasePersistedClaim: (saved, proof) =>
          Queue.offer(releases, { id: saved.id, confirmedStopped: proof.confirmedStopped }).pipe(
            Effect.andThen(recovering ? Deferred.await(ack) : Effect.void),
            Effect.as(recovering),
          ),
      });
    const expectedRelease = { id: claim.id, confirmedStopped };
    const expectedStatus =
      gone || outcome === "direct cancel" ? "cancelled" : failed ? "failed" : "completed";
    const read = (env: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
      env.orchestrator
        .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
        .pipe(Effect.map(({ subagents }) => subagents[0]));
    const { taskId, result, waits, stops } = yield* Effect.scoped(
      Effect.gen(function* () {
        const a = yield* makeLaptop(
          database,
          offers,
          linking,
          Deferred.await(begin),
          makePlacement(false),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        if (outcome === "runless") yield* Ref.set(thread.runless, true);
        const { taskId } = yield* delegateToBox(a);
        if (gone) {
          yield* a.threads.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("command:cancel-before-peer-lookup"),
            parentThreadId,
            taskId,
            status: "cancelled",
            result: "Cancelled locally.",
          });
          if (outcome === "thread gone") yield* Ref.set(thread.gone, true);
          else if (outcome === "implicit proof run gone") {
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:whole-thread-stop-before-peer-lookup"),
            });
            yield* Ref.set(thread.missingRun, "implicit");
          } else {
            yield* Ref.set(thread.status, "queued");
            yield* Ref.set(thread.missingRun, true);
          }
        } else if (outcome === "direct cancel") {
          yield* Ref.set(thread.status, "queued");
          const cancelled = yield* a.call("task_cancel", { taskId });
          expect(cancelled.structuredContent).toEqual({ taskId, status: "cancel_requested" });
        } else if (outcome === "run gone with descendants") {
          yield* Ref.set(thread.nested, true);
          yield* Ref.set(thread.missingRun, true);
        } else if (outcome === "revoked") {
          const [session] = yield* b.linkedSessions;
          yield* b.auth.revokeSession(session!.sessionId);
        } else if (outcome === "deleted local parent") {
          yield* a.orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("command:delete-parent-before-peer-wait"),
            threadId: parentThreadId,
          });
        } else {
          if (outcome === "legacy terminal root") {
            yield* Ref.set(thread.legacyWait, true);
            yield* Ref.set(thread.nested, true);
            yield* Ref.set(thread.reply, "Root reply from an older peer.");
          }
          yield* Ref.set(thread.status, "completed");
          yield* Deferred.succeed(thread.finished, undefined);
        }
        yield* Deferred.succeed(begin, undefined);
        if (disabled) {
          yield* Deferred.await(attempted);
          expect(yield* Queue.size(releases)).toBe(0);
        } else {
          expect(yield* Queue.take(releases)).toEqual(expectedRelease);
          yield* Queue.take(pending.failed);
        }
        const { length: waits } = yield* Ref.get(thread.waitedFor);
        const stops = yield* Ref.get(thread.stops);
        if (!disabled) {
          yield* Queue.offer(pending.retry, undefined);
          expect(yield* Queue.take(releases)).toEqual(expectedRelease);
          yield* Queue.take(pending.failed);
          expect(yield* Ref.get(thread.waitedFor)).toHaveLength(waits);
          expect(yield* Ref.get(thread.stops)).toEqual(stops);
        }
        const task = yield* read(a, taskId);
        expect(task).toMatchObject({
          status: expectedStatus,
          remoteChild: { fleetixClaim: { ...claim, confirmedStopped } },
        });
        expect(task?.remoteChild?.stoppedThere === true).toBe(confirmedStopped);
        if (outcome === "implicit proof run gone") {
          expect(task?.result).toBe("Cancelled locally.");
          expect(yield* Ref.get(thread.waitedFor)).toEqual([undefined]);
        }
        if (outcome === "deleted local parent") {
          expect(task?.result).toBe("The calling thread was not found.");
          expect(waits).toBe(0);
          expect(stops).toEqual([]);
        }
        if (outcome === "legacy terminal root") {
          expect(task?.result).toBe("Root reply from an older peer.");
          expect(yield* Deferred.isDone(thread.nestedSettled)).toBe(false);
        }
        if (outcome === "revoked") {
          expect(task?.result).toContain("revoked");
          yield* SubscriptionRef.changes(offers).pipe(
            Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
            Stream.runHead,
          );
        }
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([
          { parentThreadId, taskId },
        ]);
        return { taskId, result: task?.result, waits, stops };
      }).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, pending.schedule)),
    );
    const after = yield* makeLaptop(database, offers, linking, Effect.void, makePlacement(true));
    yield* after.remote.start();
    expect(yield* Queue.take(releases)).toEqual(expectedRelease);
    expect((yield* read(after, taskId))?.remoteChild?.fleetixClaim).toMatchObject(claim);
    yield* Deferred.succeed(ack, undefined);
    yield* claimCleared(after, taskId);
    expect(yield* read(after, taskId)).toMatchObject({ status: expectedStatus, result });
    expect((yield* read(after, taskId))?.remoteChild?.fleetixClaim).toBeUndefined();
    expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
    expect(yield* Ref.get(thread.waitedFor)).toHaveLength(waits);
    expect(yield* Ref.get(thread.stops)).toEqual(stops);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the peer Stop for this generation is recorded. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  stopCount = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === stopCount,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 2)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      yield* Ref.set(thread.status, "interrupted");
      yield* Deferred.succeed(thread.finished, undefined);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["interrupt"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const savedFleetixClaim = { id: "claim-audit", host: "nomad" as const, holder: "laptop" };
const savedFleetixHandle = {
  claim: savedFleetixClaim,
  markRunning: () => Effect.void,
  markPersisted: () => {},
  detach: () => {},
  confirmStopped: () => {},
};
const auditPlacement = (
  overrides: Partial<
    Omit<Placement, "releasePersistedClaim"> & { releasePersistedClaim: ReleaseClaim }
  > = {},
) =>
  placementLayer({
    enabled: Effect.succeed(true),
    resolveTargetHost: () => Effect.succeedSome(savedFleetixClaim.host),
    resolveProjectKey: () => Effect.succeed("phemus"),
    rankLinks: () => Effect.succeed([]),
    acquireClaim: () => Effect.succeedSome(savedFleetixHandle),
    resumeClaim: () => Effect.succeedNone,
    releasePersistedClaim: () => Effect.succeed(true),
    ...overrides,
  });

it.effect("retries persisting Stop proof without repeating the peer transport call", () =>
  Effect.gen(function* () {
    const stops: Record<string, unknown>[] = [];
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const database = yield* Layer.build(SqlitePersistence.layerMemory);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const begin = yield* Deferred.make<void>();
    const retries = yield* steppedRetries;
    let writes = 0;
    const a = yield* makeLaptop(
      database,
      offers,
      undefined,
      Deferred.await(begin),
      auditPlacement(),
      {
        onPeerStop: (input) => stops.push(input),
        beforeDispatch: (command) =>
          command.type === "delegated_task.remote.complete" &&
          command.stoppedThere === "stopped" &&
          ++writes === 1
            ? Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Injected stop-proof write failure",
                }),
              )
            : Effect.void,
      },
    ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
    yield* linkTo(a.links, b, "full-access");
    yield* seedParent(a);
    const { taskId } = yield* delegateToBox(a);
    yield* a.threads.stopDelegatedTasks({
      threadId: parentThreadId,
      commandId: CommandId.make("command:proof-write-retry"),
    });
    yield* Ref.set(thread.status, "interrupted");
    yield* Deferred.succeed(thread.finished, undefined);
    yield* Deferred.succeed(begin, undefined);
    yield* Queue.take(retries.failed);
    expect(writes).toBe(1);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ stop: true });

    yield* Queue.offer(retries.retry, undefined);
    yield* claimCleared(a, taskId);
    expect(writes).toBe(2);
    expect(stops).toHaveLength(1);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["running", "settled", "unconfirmed", "purged", "parent purged"] as const)(
  "retries direct cancel proof persistence for a %s task without another peer Stop",
  (initial) =>
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const database = yield* Layer.build(SqlitePersistence.layerMemory);
      const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const taskId = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(
            database,
            offers,
            linking,
            Effect.never,
            initial === "purged" ? Layer.empty : auditPlacement(),
          );
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const { taskId } = yield* delegateToBox(before);
          if (initial !== "running") {
            yield* before.threads.dispatch({
              type: "delegated_task.remote.complete",
              commandId: CommandId.make("command:finish-before-direct-cancel"),
              parentThreadId,
              taskId,
              status: "completed",
              result: "Done.",
            });
          }
          return taskId;
        }),
      );
      if (initial === "unconfirmed") yield* Ref.set(thread.missingRun, "implicit");
      yield* Ref.set(thread.status, "interrupted");
      yield* Deferred.succeed(thread.finished, undefined);
      const retries = yield* steppedRetries;
      const released = yield* Deferred.make<boolean>();
      const stops: Record<string, unknown>[] = [];
      let writes = 0;
      let follows = 0;
      const a = yield* makeLaptop(
        database,
        offers,
        linking,
        Effect.sync(() => {
          follows++;
        }),
        initial === "purged"
          ? Layer.empty
          : auditPlacement({
              releasePersistedClaim: (_, proof) =>
                Deferred.succeed(released, proof.confirmedStopped).pipe(Effect.as(true)),
            }),
        {
          onPeerStop: (input) => stops.push(input),
          beforeDispatch: (command) =>
            command.type === "delegated_task.remote.complete" &&
            command.stoppedThere === (initial === "unconfirmed" ? "unreachable" : "stopped") &&
            ++writes === 1
              ? Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Injected direct cancel proof-write failure",
                  }),
                )
              : Effect.void,
        },
      ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      const cancel = yield* a.call("task_cancel", { taskId }).pipe(Effect.forkScoped);
      yield* Queue.take(retries.failed);
      expect(writes).toBe(1);
      expect(stops).toEqual([
        expect.objectContaining(initial === "running" ? { runId: boxRunId } : { stop: true }),
      ]);
      expect(yield* Deferred.isDone(released)).toBe(false);
      if (initial === "purged") {
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ${taskId}`;
      } else if (initial === "parent purged") {
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${parentThreadId}`;
      }
      yield* Queue.offer(retries.retry, undefined);
      expect((yield* Fiber.join(cancel)).structuredContent).toEqual({
        taskId,
        status: initial === "running" ? "cancel_requested" : "completed",
      });
      if (initial === "parent purged") {
        yield* TestClock.adjust("0 seconds");
        expect(follows).toBe(1);
        expect(yield* Queue.size(retries.failed)).toBe(0);
        expect(yield* Deferred.isDone(released)).toBe(false);
      } else if (initial !== "purged") {
        expect(yield* Deferred.await(released)).toBe(initial !== "unconfirmed");
        const cleared = yield* claimCleared(a, taskId);
        if (initial === "unconfirmed") {
          expect(Option.getOrThrow(cleared).event).toMatchObject({
            payload: {
              status: "completed",
              result: "Done.",
              remoteChild: { stopUnavailable: true },
            },
          });
        }
      }
      expect(writes).toBe(2);
      expect(stops).toHaveLength(1);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["completion", "newer Stop"] as const)(
  "a run-scoped cancel remains safe when superseded by %s",
  (winner) =>
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const database = yield* Layer.build(SqlitePersistence.layerMemory);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const following = yield* Deferred.make<void>();
      const resumeFollower = yield* Deferred.make<void>();
      const writingCancel = yield* Deferred.make<void>();
      const writeCancel = yield* Deferred.make<void>();
      const retries = yield* steppedRetries;
      const stops: Record<string, unknown>[] = [];
      const a = yield* makeLaptop(
        database,
        offers,
        undefined,
        Deferred.succeed(following, undefined).pipe(Effect.andThen(Deferred.await(resumeFollower))),
        auditPlacement(),
        {
          onPeerStop: (input) => stops.push(input),
          beforeDispatch: (command) =>
            command.type === "delegated_task.remote.complete" && command.status === "cancelled"
              ? Deferred.succeed(writingCancel, undefined).pipe(
                  Effect.andThen(Deferred.await(writeCancel)),
                )
              : Effect.void,
        },
      ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const { taskId } = yield* delegateToBox(a);
      yield* Deferred.await(following);
      const input = { taskId, clientRequestId: "cancel-that-raced" };
      const cancel = yield* a.call("task_cancel", input).pipe(Effect.forkScoped);
      yield* Deferred.await(writingCancel);
      expect(stops).toEqual([expect.objectContaining({ runId: boxRunId })]);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      if (winner === "completion") {
        yield* a.threads.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:completion-won-cancel-race"),
          parentThreadId,
          taskId,
          status: "completed",
          result: "Done before the cancel write.",
          stoppedThere: "ran-out",
        });
      } else {
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:whole-thread-stop-won-cancel-race"),
        });
      }
      yield* Deferred.succeed(writeCancel, undefined);
      const cancelled = yield* Effect.raceFirst(
        Fiber.join(cancel),
        Queue.take(retries.failed).pipe(Effect.andThen(Effect.die("Retried a superseded cancel"))),
      );
      expect(cancelled.structuredContent).toEqual({
        taskId,
        status: "cancel_requested",
      });
      expect((yield* a.call("task_cancel", input)).structuredContent).toEqual({
        taskId,
        status: winner === "completion" ? "completed" : "interrupted",
      });
      yield* Deferred.succeed(resumeFollower, undefined);
      const cleared = yield* claimCleared(a, taskId);
      expect(Option.getOrThrow(cleared).event).toMatchObject({
        payload:
          winner === "completion"
            ? { status: "completed", result: "Done before the cancel write." }
            : { status: "interrupted", remoteChild: { stopCount: 2 } },
      });
      expect(stops).toHaveLength(2);
      if (winner === "completion") {
        expect(stops[1]).toMatchObject({
          runId: boxRunId,
          clientRequestId: stops[0]?.clientRequestId,
        });
        expect(stops[1]?.stop).not.toBe(true);
      } else {
        expect(stops[1]).toMatchObject({ stop: true });
        expect(stops[1]?.clientRequestId).not.toBe(stops[0]?.clientRequestId);
      }
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["unconfirmed workload", "unreachable peer"] as const)(
  "a direct Stop clears old proof before a saved result's %s",
  (failure) =>
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const database = yield* Layer.build(SqlitePersistence.layerMemory);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const retries = yield* steppedRetries;
      const releases: boolean[] = [];
      const a = yield* makeLaptop(
        database,
        offers,
        undefined,
        Effect.void,
        auditPlacement({
          releasePersistedClaim: (_, proof) =>
            Effect.sync(() => {
              releases.push(proof.confirmedStopped);
              return releases.length > 1;
            }),
        }),
      ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const { taskId } = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Queue.take(retries.failed);
      expect(releases).toEqual([true]);

      if (failure === "unreachable peer") yield* a.links.unlink(box.environmentId);
      else yield* Ref.set(thread.missingRun, "implicit");
      expect((yield* a.call("task_cancel", { taskId })).structuredContent).toEqual({
        taskId,
        status: "completed",
      });
      if (failure === "unreachable peer") {
        const {
          subagents: [task],
        } = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [taskId],
        });
        expect(task?.remoteChild).toMatchObject({ stopCount: 1, stoppedThere: false });
        expect(task?.remoteChild?.fleetixClaim?.confirmedStopped).toBeUndefined();
      }
      yield* Queue.offer(retries.retry, undefined);
      const cleared = yield* claimCleared(a, taskId);
      expect(Option.getOrThrow(cleared).event).toMatchObject({
        payload: { status: "completed", remoteChild: { stopCount: 1, stopUnavailable: true } },
      });
      expect(releases).toEqual([true, false]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a new Stop during release backoff renews once and discards the old stop proof", () =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const database = yield* Layer.build(SqlitePersistence.layerMemory);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const begin = yield* Deferred.make<void>();
    const retries = yield* steppedRetries;
    const releases: boolean[] = [];
    let active = 0;
    let resumes = 0;
    const a = yield* makeLaptop(
      database,
      offers,
      undefined,
      Deferred.await(begin),
      auditPlacement({
        acquireClaim: () =>
          Effect.gen(function* () {
            active++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                active--;
              }),
            );
            return Option.some(savedFleetixHandle);
          }),
        resumeClaim: () =>
          Effect.gen(function* () {
            expect(active).toBe(0);
            active++;
            resumes++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                active--;
              }),
            );
            return Option.some(savedFleetixHandle);
          }),
        releasePersistedClaim: (_, proof) =>
          Effect.sync(() => {
            expect(active).toBe(0);
            releases.push(proof.confirmedStopped);
            return releases.length > 1;
          }),
      }),
    ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
    yield* linkTo(a.links, b, "full-access");
    yield* seedParent(a);
    const { taskId } = yield* delegateToBox(a);
    yield* Ref.set(thread.status, "completed");
    yield* Deferred.succeed(thread.finished, undefined);
    yield* Deferred.succeed(begin, undefined);
    yield* Queue.take(retries.failed);
    expect(releases).toEqual([true]);
    yield* a.threads.stopDelegatedTasks({
      threadId: parentThreadId,
      commandId: CommandId.make("command:stop-during-release-backoff"),
    });
    yield* a.orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete-parent-after-stop"),
      threadId: parentThreadId,
    });

    yield* Queue.offer(retries.retry, undefined);
    yield* claimCleared(a, taskId);
    expect(resumes).toBe(1);
    expect(active).toBe(0);
    expect(releases).toEqual([true, false]);
    expect(yield* Ref.get(thread.stops)).toEqual([]);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stale run_not_found cannot acknowledge a newer whole-thread Stop", () =>
  Effect.gen(function* () {
    const stops: Record<string, unknown>[] = [];
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const database = yield* Layer.build(SqlitePersistence.layerMemory);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const begin = yield* Deferred.make<void>();
    const waiting = yield* Deferred.make<void>();
    const missing = yield* Deferred.make<void>();
    const a = yield* makeLaptop(
      database,
      offers,
      undefined,
      Deferred.await(begin),
      auditPlacement(),
      { onPeerStop: (input) => stops.push(input) },
    );
    yield* linkTo(a.links, b, "full-access");
    yield* seedParent(a);
    const { taskId } = yield* delegateToBox(a);
    yield* a.threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("command:cancel-run-before-stop"),
      parentThreadId,
      taskId,
      status: "cancelled",
      result: "Cancelled locally.",
    });
    yield* Ref.set(thread.status, "queued");
    yield* Ref.set(
      thread.beforeInterrupt,
      Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(missing))),
    );
    yield* Deferred.succeed(begin, undefined);
    yield* Deferred.await(waiting);
    expect(stops).toEqual([expect.objectContaining({ runId: boxRunId })]);

    yield* a.threads.stopDelegatedTasks({
      threadId: parentThreadId,
      commandId: CommandId.make("command:newer-whole-thread-stop"),
    });
    yield* Ref.set(thread.missingRun, true);
    yield* Ref.set(thread.status, "interrupted");
    yield* Deferred.succeed(thread.finished, undefined);
    yield* Deferred.succeed(missing, undefined);
    yield* claimCleared(a, taskId);
    expect(stops).toEqual([
      expect.objectContaining({ runId: boxRunId }),
      expect.objectContaining({ stop: true }),
    ]);
    expect(stops[1]?.runId).toBeUndefined();
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  "attested with newer active",
  "legacy terminal receipt with newer active",
  "legacy task without peer run",
  "old terminal",
  "old missing",
  "queued then completed",
] as const)("releases only the scoped workload with attestation: %s", (scenario) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread);
    const database = yield* Layer.build(SqlitePersistence.layerMemory);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const begin = yield* Deferred.make<void>();
    const released = yield* Deferred.make<boolean>();
    const stops: Record<string, unknown>[] = [];
    const a = yield* makeLaptop(
      database,
      offers,
      undefined,
      Deferred.await(begin),
      auditPlacement({
        releasePersistedClaim: (_, proof) =>
          Deferred.succeed(released, proof.confirmedStopped).pipe(Effect.as(true)),
      }),
      { onPeerStop: (input) => stops.push(input) },
    );
    yield* linkTo(a.links, b, "full-access");
    yield* seedParent(a);
    const { taskId } = yield* delegateToBox(a);
    const attested = scenario === "attested with newer active";
    const unknownRun = scenario === "legacy task without peer run";
    yield* Ref.set(thread.legacyWait, !attested);
    if (scenario === "queued then completed") {
      yield* Ref.set(thread.status, "queued");
      yield* Ref.set(thread.beforeInterrupt, Ref.set(thread.status, "completed"));
      expect((yield* a.call("task_cancel", { taskId })).structuredContent).toEqual({
        taskId,
        status: "cancel_requested",
      });
    } else {
      yield* Ref.set(thread.status, "completed");
      if (attested || unknownRun || scenario === "legacy terminal receipt with newer active") {
        yield* Ref.set(thread.sent, ["Newer work"]);
      } else {
        yield* Ref.set(thread.newerRuns, 50);
      }
      yield* Ref.set(thread.missingRun, scenario === "old missing");
      if (unknownRun) {
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET payload_json = json_remove(payload_json, '$.remoteChild.runId')
          WHERE subagent_id = ${taskId}
        `;
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          runId: parentRunId,
          commandId: CommandId.make("command:scoped-stop-legacy-task"),
        });
      } else {
        yield* a.threads.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:cancel-old-root"),
          parentThreadId,
          taskId,
          status: "cancelled",
          result: "Cancelled locally.",
        });
      }
    }
    yield* Deferred.succeed(begin, undefined);
    expect(yield* Deferred.await(released)).toBe(attested);
    yield* claimCleared(a, taskId);
    if (unknownRun) {
      expect(stops).toEqual([]);
    } else {
      expect(new Set(stops.map(({ clientRequestId }) => clientRequestId)).size).toBe(1);
      for (const stop of stops) {
        expect(stop).toMatchObject({ runId: boxRunId });
        expect(stop.stop).not.toBe(true);
      }
    }
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["legacy release", "Stop event wins startup"] as const)(
  "recovers saved Fleetix obligations: %s",
  (scenario) =>
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const database = yield* Layer.build(SqlitePersistence.layerMemory);
      const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const taskId = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(
            database,
            offers,
            linking,
            Effect.never,
            auditPlacement(),
          );
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const { taskId } = yield* delegateToBox(before);
          if (scenario === "legacy release") {
            const {
              subagents: [task],
            } = yield* before.threads.getThreadRecords(parentThreadId, ["subagents"], {
              subagentIds: [taskId],
            });
            const now = yield* DateTime.now;
            yield* before.sink.write({
              commandId: CommandId.make("command:seed-legacy-stop"),
              events: [
                {
                  id: EventId.make("event:seed-legacy-stop"),
                  type: "subagent.updated",
                  threadId: parentThreadId,
                  nodeId: taskId,
                  driver: task!.driver,
                  occurredAt: now,
                  payload: {
                    ...task!,
                    status: "cancelled",
                    result: "Cancelled by a previous version.",
                    completedAt: now,
                    updatedAt: now,
                    remoteChild: { ...task!.remoteChild!, stoppedThere: true },
                  },
                },
              ],
            });
          }
          return taskId;
        }),
      );

      const scanning = yield* Deferred.make<void>();
      const finishScan = yield* Deferred.make<void>();
      const released = yield* Deferred.make<boolean>();
      let resumes = 0;
      let renewing = false;
      const after = yield* makeLaptop(
        database,
        offers,
        linking,
        Effect.void,
        auditPlacement({
          resumeClaim: (claim) =>
            Effect.gen(function* () {
              resumes++;
              renewing = true;
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  renewing = false;
                }),
              );
              return Option.some({
                ...savedFleetixHandle,
                claim,
                detach: () => {
                  renewing = false;
                },
              });
            }),
          releasePersistedClaim: (_, proof) =>
            Deferred.succeed(released, proof.confirmedStopped).pipe(Effect.as(true)),
        }),
        {
          beforeRecoveryScan: Deferred.succeed(scanning, undefined).pipe(
            Effect.andThen(Deferred.await(finishScan)),
          ),
        },
      );
      yield* after.remote.start();
      yield* Deferred.await(scanning);
      if (scenario === "Stop event wins startup") {
        yield* Ref.set(thread.holdFirstStop, true);
        yield* after.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop-during-startup"),
        });
        yield* Deferred.await(thread.stopStarted);
        expect(resumes).toBe(1);
        expect(renewing).toBe(true);
        yield* Deferred.succeed(finishScan, undefined);
        yield* Ref.set(thread.status, "interrupted");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Deferred.succeed(thread.releaseStop, undefined);
        expect(yield* Deferred.await(released)).toBe(true);
        expect(resumes).toBe(1);
        expect(renewing).toBe(false);
      } else {
        yield* Deferred.succeed(finishScan, undefined);
        expect(yield* Deferred.await(released)).toBe(false);
        expect(resumes).toBe(0);
        expect(yield* Ref.get(thread.stops)).toEqual([]);
      }
      yield* claimCleared(after, taskId);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "recovers a Fleetix claim for a peer follow-up that launched but could not be recorded",
  () =>
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const database = yield* Layer.build(SqlitePersistence.layerMemory);
      const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const releases = yield* Queue.unbounded<ReadonlyArray<string>>();
      let claims = 0;
      const placement = (ack: boolean) =>
        FleetixPlacement.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeedContext(database),
              Layer.succeed(HostProcess.Environment, {
                CANICODE_FLEETIX_PLACEMENT: "1",
                CANICODE_FLEETIX_HOST_MAP: `${box.environmentId}=nomad`,
                CANICODE_FLEETIX_PROJECT_MAP: "app=phemus",
              }),
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: ({ args }) =>
                  Effect.gen(function* () {
                    const release = args[4] === "release";
                    if (release) yield* Queue.offer(releases, args.slice(5));
                    const id = args[4] === "claim" ? `claim-${++claims}` : args[5];
                    return {
                      code: ExitCode(release && !ack ? 1 : 0),
                      stdout: JSON.stringify({
                        schemaVersion: 1,
                        ok: true,
                        data: release ? { outcome: "reconciling" } : { ...savedFleetixClaim, id },
                      }),
                      stderr: "",
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    };
                  }),
              }),
            ),
          ),
          Layer.orDie,
        );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(
            database,
            offers,
            linking,
            Effect.void,
            placement(false),
            {
              beforeDispatch: (command) =>
                command.type === "delegated_task.remote.request" &&
                command.task === "Unrecorded follow-up"
                  ? Effect.fail(
                      new Orchestrator.OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: "Injected follow-up recording failure",
                      }),
                    )
                  : Effect.void,
            },
          );
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const delegated = yield* delegateToBox(before);
          const failed = yield* before.call("t3_thread_send", {
            environmentId: box.environmentId,
            threadId: delegated.remoteChild.threadId,
            message: "Unrecorded follow-up",
          });
          expect(failed.isError).toBe(true);
          expect(JSON.stringify(failed.content)).toContain("its task was not recorded");
          expect(yield* Ref.get(thread.sent)).toEqual(["Unrecorded follow-up"]);
          expect(yield* before.projections.getOpenRemoteDelegatedTasks).toEqual([
            { parentThreadId, taskId: delegated.taskId },
          ]);
        }),
      );
      expect(yield* Queue.take(releases)).toEqual(["claim-2", "--holder", "laptop"]);
      const after = yield* makeLaptop(database, offers, linking, Effect.void, placement(true));
      yield* after.remote.start();
      expect(yield* Queue.take(releases)).toEqual(["claim-2", "--holder", "laptop"]);
      expect(claims).toBe(2);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
