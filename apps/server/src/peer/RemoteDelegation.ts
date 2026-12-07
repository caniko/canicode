import {
  CommandId,
  type EnvironmentId,
  NodeId,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type ProjectId,
  type ProviderInstanceId,
  ProviderDriverKind,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as FleetixPlacement from "./FleetixPlacement.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `t3_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<
        OrchestratorMcpThreadSendInput,
        "threadId" | "message" | "mode" | "freshContext" | "outputSchema" | "clientRequestId"
      >,
      send: Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const placement = yield* Effect.serviceOption(FleetixPlacement.FleetixPlacement);
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const admitted = new Map<string, Deferred.Deferred<{ taskId: NodeId }, OrchestratorMcpFailure>>();
  const admittedFollowUps = new Map<
    string,
    Deferred.Deferred<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>
  >();

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  const findAcceptedTaskId = Effect.fn("RemoteDelegation.findAcceptedTaskId")(function* (
    parentThreadId: ThreadId,
    commandId: CommandId,
  ) {
    const derivedTaskId = IdAllocator.derive.delegatedTaskNode({ commandId });
    return yield* readTask(parentThreadId, derivedTaskId).pipe(
      Effect.map(({ task }) => task?.id),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const resolveRemoteProjectDescriptor = Effect.fn(
    "RemoteDelegation.resolveRemoteProjectDescriptor",
  )(function* (
    scope: McpInvocationContext.McpInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ): Effect.fn.Return<FleetixPlacement.FleetixProjectDescriptor> {
    const project = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_project_read, environmentId, { projectId })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (project === undefined) return { id: projectId };
    return {
      id: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      repositoryKey: project.repositoryIdentity?.canonicalKey,
    };
  });

  const resolveFleetixAdmission = Effect.fn("RemoteDelegation.resolveFleetixAdmission")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    environmentId: EnvironmentId,
    resolveProject: () => Effect.Effect<FleetixPlacement.FleetixProjectDescriptor | undefined>,
  ) {
    const fleetix = Option.getOrUndefined(placement);
    const fleetixEnabled = fleetix !== undefined && (yield* fleetix.enabled);
    const link = fleetixEnabled
      ? yield* links.get(environmentId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.message,
              }),
          ),
        )
      : yield* links.get(environmentId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
    if (fleetix === undefined || !fleetixEnabled || link === undefined) {
      return { fleetix, link, targetHost: undefined, fleetixProject: undefined };
    }
    const targetHost = Option.getOrUndefined(
      yield* fleetix.resolveTargetHost(link).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            }),
        ),
      ),
    );
    if (targetHost === undefined) {
      return { fleetix, link, targetHost: undefined, fleetixProject: undefined };
    }
    const descriptor = (yield* resolveProject()) ?? { id: environmentId };
    const fleetixProject = yield* fleetix.resolveProjectKey(targetHost, descriptor).pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: error.message,
          }),
      ),
    );
    return { fleetix, link, targetHost, fleetixProject };
  });

  const forkManagedFollower = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    handle: FleetixPlacement.FleetixClaimHandle | undefined,
    close: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>,
  ) => {
    handle?.markPersisted();
    return Effect.gen(function* () {
      if (handle !== undefined) yield* handle.markRunning();
      const confirmedStopped = yield* followOne(parentThreadId, taskId);
      if (confirmedStopped) handle?.confirmStopped();
    }).pipe(
      Effect.interruptible,
      Effect.onExit(close),
      Effect.forkIn(followers, { startImmediately: true }),
    );
  };

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities.resolve(here.workspaceRoot))?.canonicalKey;
    if (key === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const matches: Array<{ readonly id: ProjectId; readonly title: string }> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      matches.push(
        ...listed.projects.filter((project) => project.repositoryIdentity?.canonicalKey === key),
      );
      cursor = listed.nextCursor;
    }
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${key}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /** The instance there of the driver the caller named, preferring the one this thread runs on, as a task here does. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
  ) {
    const { providers } = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {});
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ?? candidates[0];
    if (chosen === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
      });
    }
    return chosen.providerInstanceId;
  });

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      // One key for the launch there and the record here, so a retry finds both.
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const commandId = CommandId.make(
        `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
      );
      // Resolve already-accepted retries before active-parent checks, project lookup, or admission.
      if (input.clientRequestId !== undefined) {
        const acceptedTaskId = yield* findAcceptedTaskId(scope.thread.threadId, commandId);
        if (acceptedTaskId !== undefined) return { taskId: acceptedTaskId };
      }
      const parent = yield* threads.getThreadRecords(scope.thread.threadId, ["runs"]).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The calling thread was not found.",
            }),
        ),
      );
      const parentRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Delegated tasks require an active run owned by this MCP provider session.",
        });
      }
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      // A worktree there would branch from a commit this checkout has and the
      // other may not, so a remote task runs in that project's checkout.
      if (input.isolation === "worktree") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            'A task in a linked environment runs in that project\'s checkout; isolation "worktree" is not supported there. Omit isolation, or use t3_thread_launch with environmentId and a worktree workspaceStrategy.',
        });
      }
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const inherited = parent.thread.modelSelection;
      const instanceId =
        target.driverKind === undefined
          ? (target.providerInstanceId ?? inherited.instanceId)
          : yield* resolveRemoteInstance(scope, target.environmentId, {
              driverKind: target.driverKind,
              providerInstanceId: target.providerInstanceId,
              inheritedInstanceId: inherited.instanceId,
            });
      const model =
        target.model ?? (instanceId === inherited.instanceId ? inherited.model : undefined);
      if (model === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass target.model from orchestrator_capabilities with this environmentId.",
        });
      }
      const inheritedOptions =
        instanceId === inherited.instanceId && model === inherited.model
          ? inherited.options
          : undefined;
      // Only full access may pick an agent's own mode there, and the other side cannot see
      // that this thread already runs in one. Below that the task starts in the agent's default.
      const options =
        target.options ??
        (inheritedOptions === undefined ||
        (parent.thread.runtimeMode === "full-access" &&
          (yield* links.get(target.environmentId).pipe(
            Effect.map((link) => Option.getOrUndefined(link)?.access === "full-access"),
            Effect.orElseSucceed(() => false),
          )))
          ? inheritedOptions
          : withoutAgentModePicks(
              inheritedOptions,
              providerOptionDescriptors(
                (yield* providerRegistry.getProviders).find(
                  (provider) => provider.instanceId === instanceId,
                ),
              ),
            ));
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      );
      const task = taskPrompt(input);
      const title = input.title ?? parent.thread.title;
      const { fleetix, link, targetHost, fleetixProject } = yield* resolveFleetixAdmission(
        scope,
        target.environmentId,
        () => resolveRemoteProjectDescriptor(scope, target.environmentId, projectId),
      );
      const launchThere = Effect.fn("RemoteDelegation.launchThere")(function* () {
        return yield* forwarding.call(
          scope,
          ProjectToolkit.tools.t3_thread_launch,
          target.environmentId,
          {
            projectId,
            title,
            modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
            ...(runtimeMode === undefined ? {} : { runtimeMode }),
            ...(interactionMode === undefined ? {} : { interactionMode }),
            message: task,
            clientRequestId: `delegate:${scope.thread.threadId}:${key}`,
            // The thread there shows it is this thread's subagent, with a way back.
            delegatedFrom: {
              environmentId: hereId,
              threadId: parent.thread.id,
              title: parent.thread.title,
            },
          },
        );
      });
      const recordLaunch = Effect.fn("RemoteDelegation.recordLaunch")(function* (
        launched: Tool.Success<typeof ProjectToolkit.tools.t3_thread_launch>,
        claimHandle: FleetixPlacement.FleetixClaimHandle | undefined,
      ) {
        const remoteChild: OrchestrationV2RemoteTaskChild = {
          environmentId: target.environmentId,
          threadId: launched.threadId,
          label: link?.label ?? target.environmentId,
          title,
          ...(launched.runId === null ? {} : { runId: launched.runId }),
          ...(claimHandle === undefined
            ? {}
            : {
                fleetixClaim: {
                  id: claimHandle.claim.id,
                  host: claimHandle.claim.host,
                  holder: claimHandle.claim.holder,
                },
              }),
        };
        const recorded = yield* threads
          .dispatch({
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId: scope.thread.threadId,
            parentRunId: parentRun.id,
            parentNodeId,
            task,
            ...(input.title === undefined ? {} : { title: input.title }),
            // The driver runs there; this side only labels the task with it.
            driver: ProviderDriverKind.make("remote"),
            modelSelection: launched.modelSelection,
            remoteChild,
            completionWake: input.mode === "wait" ? "settled_only" : "always",
          })
          .pipe(
            // The cause goes to the log; the caller learns only that recording failed.
            Effect.tapError((cause) =>
              Effect.logWarning("remote-delegation.record-failed", {
                parentThreadId: scope.thread.threadId,
                cause,
              }),
            ),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Unable to record the delegated task.",
                }),
            ),
            // Nothing here follows a thread the task was never recorded for, so stop it there.
            // A crash between the launch and this record still leaves it running there
            // until a retry with the same clientRequestId records it.
            Effect.tapError(() =>
              stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
                Effect.ignoreCause({ log: true }),
              ),
            ),
          );
        const taskEvent = recorded.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        const taskId =
          taskEvent?.event.type === "subagent.updated"
            ? taskEvent.event.payload.id
            : // A replayed request recorded the task the first time.
              yield* threads.getThreadRecords(scope.thread.threadId, ["subagents"]).pipe(
                Effect.map(
                  ({ subagents }) =>
                    subagents.find((task) => task.remoteChild?.threadId === launched.threadId)?.id,
                ),
                Effect.orElseSucceed(() => undefined),
              );
        if (taskId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The delegated task was not recorded.",
          });
        }
        return { taskId };
      });

      if (fleetix === undefined || targetHost === undefined) {
        const launched = yield* launchThere();
        const result = yield* recordLaunch(launched, undefined);
        yield* followOne(scope.thread.threadId, result.taskId).pipe(Effect.forkIn(followers));
        return result;
      }

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Reserve commandId synchronously before any async lookup so concurrent retries serialize.
          const previous = admitted.get(commandId);
          if (previous !== undefined) return yield* restore(Deferred.await(previous));
          const result = yield* Deferred.make<{ taskId: NodeId }, OrchestratorMcpFailure>();
          const claimScope = yield* Scope.fork(followers);
          admitted.set(commandId, result);
          const close = (exit: Exit.Exit<unknown, unknown>) =>
            Scope.close(claimScope, exit).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  admitted.delete(commandId);
                }),
              ),
            );
          const acquired = yield* restore(
            Effect.gen(function* () {
              const replayed = yield* findAcceptedTaskId(scope.thread.threadId, commandId);
              if (replayed !== undefined) {
                return { replayed: true as const, taskId: replayed };
              }
              const handle = Option.getOrUndefined(
                yield* fleetix
                  .acquireClaim({
                    targetHost,
                    ...(fleetixProject === undefined ? {} : { project: fleetixProject }),
                    holder: `canicode:${hereId}`,
                    idempotencyKey: commandId,
                  })
                  .pipe(
                    Scope.provide(claimScope),
                    Effect.mapError(
                      (error) =>
                        new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: error.message,
                        }),
                    ),
                  ),
              );
              const launched = yield* launchThere();
              return { replayed: false as const, launched, handle };
            }),
          ).pipe(Effect.exit);
          if (Exit.isFailure(acquired)) {
            yield* close(Exit.void);
            yield* Deferred.done(result, Exit.failCause(acquired.cause));
            return yield* Effect.failCause(acquired.cause);
          }
          if (acquired.value.replayed) {
            yield* close(Exit.void);
            const replayedResult = { taskId: acquired.value.taskId };
            yield* Deferred.succeed(result, replayedResult);
            return replayedResult;
          }
          // Record and hand off to the service-scoped follower uninterruptibly so caller
          // disconnect cannot strand a committed remote task without a follower or heartbeat.
          const { launched, handle } = acquired.value;
          const recordedOutcome = yield* recordLaunch(launched, handle).pipe(Effect.exit);
          if (Exit.isFailure(recordedOutcome)) {
            yield* close(Exit.void);
            yield* Deferred.done(result, Exit.failCause(recordedOutcome.cause));
            return yield* Effect.failCause(recordedOutcome.cause);
          }
          yield* forkManagedFollower(
            scope.thread.threadId,
            recordedOutcome.value.taskId,
            handle,
            close,
          );
          yield* Deferred.succeed(result, recordedOutcome.value);
          return recordedOutcome.value;
        }),
      );
    },
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, send) {
      const parentThreadId = scope.thread?.threadId;
      const fleetixService = Option.getOrUndefined(placement);
      const fleetixEnabled = fleetixService !== undefined && (yield* fleetixService.enabled);
      const matchesTarget = (task: OrchestrationV2Subagent, threadId: ThreadId) =>
        task.remoteChild?.environmentId === environmentId && task.remoteChild.threadId === threadId;
      // Orchestrator.ts can convert even explicit steer/restart into a new start_immediately run
      // if the active turn finishes or Stop reaches it, so every remote-child send must admit first.
      const parentBefore =
        parentThreadId === undefined
          ? undefined
          : fleetixEnabled
            ? yield* threads.getThreadRecords(parentThreadId, ["runs", "subagents"]).pipe(
                Effect.mapError(
                  () =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "Unable to inspect parent thread state before Fleetix admission.",
                    }),
                ),
              )
            : yield* threads
                .getThreadRecords(parentThreadId, ["runs", "subagents"])
                .pipe(Effect.orElseSucceed(() => undefined));
      const targetsRemoteChild =
        parentBefore?.subagents.some((task) => matchesTarget(task, request.threadId)) ?? false;
      const needsAdmission = parentThreadId !== undefined && fleetixEnabled && targetsRemoteChild;

      const recordFollowUp = Effect.fn("RemoteDelegation.recordFollowUp")(function* (
        sent: OrchestratorMcpThreadSendResult,
        claimHandle: FleetixPlacement.FleetixClaimHandle | undefined,
      ) {
        if (parentThreadId === undefined || sent.delivery === "steered") {
          return {
            sent,
            taskId: undefined,
            isReplay: false,
            existingClaimId: undefined,
            startsDistinctRun: false,
          };
        }
        const parent = yield* threads
          .getThreadRecords(parentThreadId, ["runs", "subagents"])
          .pipe(Effect.orElseSucceed(() => undefined));
        const isThere = (task: OrchestrationV2Subagent) => matchesTarget(task, sent.threadId);
        // Check first if this messageId was already recorded (e.g. post-restart replay of a
        // replacement `delivery: "restarted"` send whose runId is now tracked on that task).
        const commandId = CommandId.make(
          `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
        );
        const derivedTaskId = IdAllocator.derive.delegatedTaskNode({ commandId });
        const existingByCommand = parent?.subagents.find((task) => task.id === derivedTaskId);
        if (existingByCommand !== undefined) {
          return {
            sent,
            taskId: existingByCommand.id,
            isReplay: true,
            existingClaimId: existingByCommand.remoteChild?.fleetixClaim?.id,
            startsDistinctRun: true,
          };
        }
        // A provider without in-place restart stops the turn and queues a distinct replacement
        // run while still reporting `delivery: "restarted"`. Track it whenever sent.runId is new.
        const reusesTrackedRun =
          sent.delivery === "restarted" &&
          (parent?.subagents.some((task) => isThere(task) && task.remoteChild?.runId === sent.runId) ??
            false);
        const startsDistinctRun =
          sent.delivery === "started" ||
          sent.delivery === "queued" ||
          (sent.delivery === "restarted" && !reusesTrackedRun);
        if (!startsDistinctRun) {
          return {
            sent,
            taskId: undefined,
            isReplay: false,
            existingClaimId: undefined,
            startsDistinctRun: false,
          };
        }
        const finished = parent?.subagents.find((task) => isThere(task) && task.result !== null);
        // When a Fleetix-admitted send started/queued/replaced a real run before the prior local
        // task projected its result, still record and track it so its claim stays owned.
        const template =
          finished ??
          (claimHandle !== undefined ? parent?.subagents.find((task) => isThere(task)) : undefined);
        // Bound as a follow-up here is: a background caller's foreground run may have ended.
        const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
        if (
          template?.remoteChild === undefined ||
          template.model === null ||
          parentRun === null ||
          parentRun.rootNodeId === null
        ) {
          return {
            sent,
            taskId: undefined,
            isReplay: false,
            existingClaimId: undefined,
            startsDistinctRun: true,
          };
        }
        const recorded = yield* threads
          .dispatch({
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId,
            task: request.message,
            ...(template.title === null ? {} : { title: template.title }),
            driver: template.driver,
            modelSelection: { instanceId: template.providerInstanceId, model: template.model },
            remoteChild: {
              environmentId,
              threadId: sent.threadId,
              label: template.remoteChild.label,
              runId: sent.runId,
              ...(claimHandle === undefined
                ? {}
                : {
                    fleetixClaim: {
                      id: claimHandle.claim.id,
                      host: claimHandle.claim.host,
                      holder: claimHandle.claim.holder,
                    },
                  }),
            },
            completionWake: "always",
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("remote-delegation.followup-record-failed", {
                parentThreadId,
                cause,
              }),
            ),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message:
                    request.clientRequestId === undefined
                      ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                      : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
                }),
            ),
          );
        const taskEvent = recorded.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        if (taskEvent?.event.type === "subagent.updated") {
          return {
            sent,
            taskId: taskEvent.event.payload.id,
            isReplay: recorded.replayed === true,
            existingClaimId: taskEvent.event.payload.remoteChild?.fleetixClaim?.id,
            startsDistinctRun: true,
          };
        }
        // A replayed request recorded the task the first time.
        const existing = yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
          Effect.map(({ subagents }) =>
            subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId),
          ),
          Effect.orElseSucceed(() => undefined),
        );
        return {
          sent,
          taskId: existing?.id,
          isReplay: recorded.replayed === true || existing !== undefined,
          existingClaimId: existing?.remoteChild?.fleetixClaim?.id,
          startsDistinctRun: true,
        };
      });

      if (!needsAdmission) {
        const sent = yield* send;
        const { taskId } = yield* recordFollowUp(sent, undefined);
        if (taskId === undefined || parentThreadId === undefined) return sent;
        yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
        return { ...sent, taskId };
      }

      const { fleetix, targetHost, fleetixProject } = yield* resolveFleetixAdmission(
        scope,
        environmentId,
        () =>
          forwarding
            .readThread(scope, environmentId, { threadId: request.threadId, limit: 1 })
            .pipe(
              Effect.flatMap((read) =>
                resolveRemoteProjectDescriptor(scope, environmentId, read.thread.projectId),
              ),
              Effect.orElseSucceed(() => undefined),
            ),
      );
      if (fleetix === undefined || targetHost === undefined) {
        const sent = yield* send;
        const { taskId } = yield* recordFollowUp(sent, undefined);
        if (taskId === undefined) return sent;
        yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
        return { ...sent, taskId };
      }

      // Scope idempotency keys by requestNamespace to match PeerForwarding.scopedRequestId.
      const followUpKey =
        request.clientRequestId === undefined
          ? undefined
          : `followup:${encodeURIComponent(scope.requestNamespace)}:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(request.threadId)}:${encodeURIComponent(request.clientRequestId)}`;
      const idempotencyKey = followUpKey ?? `followup:anon:${yield* random.uuidV4()}`;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (followUpKey !== undefined) {
            const previous = admittedFollowUps.get(followUpKey);
            if (previous !== undefined) return yield* restore(Deferred.await(previous));
          }
          const pendingResult =
            followUpKey === undefined
              ? undefined
              : yield* Deferred.make<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>();
          if (followUpKey !== undefined && pendingResult !== undefined) {
            admittedFollowUps.set(followUpKey, pendingResult);
          }
          const claimScope = yield* Scope.fork(followers);
          const close = (exit: Exit.Exit<unknown, unknown>) =>
            Scope.close(claimScope, exit).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (followUpKey !== undefined && admittedFollowUps.get(followUpKey) === pendingResult) {
                    admittedFollowUps.delete(followUpKey);
                  }
                }),
              ),
            );
          let acquiredHandle: FleetixPlacement.FleetixClaimHandle | undefined;
          const sentOutcome = yield* restore(
            Effect.gen(function* () {
              const handle = Option.getOrUndefined(
                yield* fleetix
                  .acquireClaim({
                    targetHost,
                    ...(fleetixProject === undefined ? {} : { project: fleetixProject }),
                    holder: `canicode:${hereId}`,
                    idempotencyKey,
                  })
                  .pipe(
                    Scope.provide(claimScope),
                    Effect.mapError(
                      (error) =>
                        new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: error.message,
                        }),
                    ),
                  ),
              );
              acquiredHandle = handle;
              const sent = yield* send;
              return { sent, handle };
            }),
          ).pipe(Effect.exit);
          if (Exit.isFailure(sentOutcome)) {
            if (acquiredHandle !== undefined) {
              // Across restart, an idempotent retry can reacquire a claim already owned by a
              // persisted task's follower; detach instead of releasing the live claim if send fails.
              const ownedClaimId = acquiredHandle.claim.id;
              const ownedByExisting = yield* threads
                .getThreadRecords(parentThreadId, ["subagents"])
                .pipe(
                  Effect.map(({ subagents }) =>
                    subagents.some((task) => task.remoteChild?.fleetixClaim?.id === ownedClaimId),
                  ),
                  Effect.orElseSucceed(() => true),
                );
              if (ownedByExisting) acquiredHandle.detach();
            }
            yield* close(Exit.void);
            if (pendingResult !== undefined) {
              yield* Deferred.done(pendingResult, Exit.failCause(sentOutcome.cause));
            }
            return yield* Effect.failCause(sentOutcome.cause);
          }
          const { sent, handle } = sentOutcome.value;
          const forkRunWatcher = (watchHandle: FleetixPlacement.FleetixClaimHandle) => {
            if (scope.thread === undefined) return close(Exit.void);
            const watchRemote: OrchestrationV2RemoteTaskChild = {
              environmentId,
              threadId: sent.threadId,
              label: environmentId,
              runId: sent.runId,
            };
            const watchScope = followScope(scope.thread, watchRemote);
            return Effect.gen(function* () {
              yield* watchHandle.markRunning();
              const terminal = yield* confirmRemoteTerminal(
                watchScope,
                watchRemote,
                FOLLOW_WAIT_MS,
                { queuedOnly: true },
              ).pipe(
                Effect.repeat({ while: (state) => state !== "terminal" }),
                Effect.as(true),
                Effect.catchTags({
                  OrchestratorMcpFailure: Effect.fn("RemoteDelegation.watchRunFailed")(function* (
                    error,
                  ) {
                    if (isFinal(error)) return false;
                    if (error.code === "invalid_request") {
                      const link = yield* links
                        .get(environmentId)
                        .pipe(Effect.orElseSucceed(() => Option.some(undefined)));
                      if (Option.isNone(link)) return false;
                    }
                    return yield* error;
                  }),
                }),
                Effect.retry(followRetry),
                Effect.orElseSucceed(() => false),
              );
              if (terminal) watchHandle.confirmStopped();
            }).pipe(
              Effect.interruptible,
              Effect.onExit(close),
              Effect.forkIn(followers, { startImmediately: true }),
              Effect.asVoid,
            );
          };
          const recordedOutcome = yield* recordFollowUp(sent, handle).pipe(Effect.exit);
          if (Exit.isFailure(recordedOutcome)) {
            // Clear the in-memory retry cache immediately so a same-key retry can re-attempt
            // recording instead of awaiting this cached failure while the watcher runs.
            if (followUpKey !== undefined && admittedFollowUps.get(followUpKey) === pendingResult) {
              admittedFollowUps.delete(followUpKey);
            }
            const startedOnPeer =
              sent.delivery === "started" ||
              sent.delivery === "queued" ||
              (sent.delivery === "restarted" &&
                !(
                  parentBefore?.subagents.some(
                    (task) =>
                      matchesTarget(task, sent.threadId) && task.remoteChild?.runId === sent.runId,
                  ) ?? false
                ));
            if (handle !== undefined && startedOnPeer) {
              // The remote run already started/queued: keep renewing its claim until terminal.
              yield* forkRunWatcher(handle);
            } else {
              yield* close(Exit.void);
            }
            if (pendingResult !== undefined) {
              yield* Deferred.done(pendingResult, Exit.failCause(recordedOutcome.cause));
            }
            return yield* Effect.failCause(recordedOutcome.cause);
          }
          const { taskId, isReplay, existingClaimId, startsDistinctRun } = recordedOutcome.value;
          if (taskId === undefined) {
            if (handle !== undefined && startsDistinctRun) {
              // Real remote run started/queued/replaced without a local task row: watch until terminal.
              yield* forkRunWatcher(handle);
              if (pendingResult !== undefined) yield* Deferred.succeed(pendingResult, sent);
              return sent;
            }
            // Steered or in-place restart reusing an already-tracked run: release unused claim.
            yield* close(Exit.void);
            if (pendingResult !== undefined) yield* Deferred.succeed(pendingResult, sent);
            return sent;
          }
          if (isReplay) {
            // Replayed send: never release the claim still owned by the original follower.
            if (handle !== undefined && existingClaimId === handle.claim.id) {
              handle.detach();
            }
            yield* close(Exit.void);
            const replayed = { ...sent, taskId };
            if (pendingResult !== undefined) yield* Deferred.succeed(pendingResult, replayed);
            return replayed;
          }
          yield* forkManagedFollower(parentThreadId, taskId, handle, close);
          const outcome = { ...sent, taskId };
          if (pendingResult !== undefined) yield* Deferred.succeed(pendingResult, outcome);
          return outcome;
        }),
      );
    },
  );

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    executedModel?: string,
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(executedModel === undefined ? {} : { executedModel }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Stops the task's own thread there as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (the follower
   * sends one, each cancel its own), and each is recorded there once however often it is sent.
   */
  const stopThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) =>
    forwarding
      .interruptThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        stop: true,
        ...(reason === undefined ? {} : { reason }),
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.map((result) => result.status));

  /**
   * Stops the task there. A follow-up whose run there is still queued shares the thread with
   * other runs, so only that run is cancelled; anything else is stopped as `stopThere` does.
   */
  const stopTaskThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
    options?: { readonly stopFollowUps?: boolean },
  ) => {
    const runId = remote.runId;
    if (runId === undefined || options?.stopFollowUps === true) {
      return stopThere(scope, remote, key, reason).pipe(
        Effect.map((status) => ({ status, queuedOnly: false })),
      );
    }
    const interruptRunOnly = () =>
      forwarding
        .interruptThread(scope, remote.environmentId, {
          threadId: remote.threadId,
          runId,
          ...(reason === undefined ? {} : { reason }),
          clientRequestId: `${key}:${remote.threadId}`,
        })
        .pipe(
          Effect.map((result) => ({ status: result.status, queuedOnly: true })),
          Effect.catchIf(
            (error) => error.code === "run_not_found",
            () => Effect.succeed({ status: "no_active_run" as const, queuedOnly: true }),
          ),
        );
    return forwarding
      .readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
      })
      .pipe(
        Effect.map((read) => read.recentRuns.find((run) => run.runId === runId)?.status),
        Effect.flatMap((status) => {
          // If the target run is queued or older than the latest 50 runs, interrupt only that run
          // rather than falling through to a whole-thread Stop that hits unrelated runs.
          if (status === "queued" || status === undefined) {
            return interruptRunOnly();
          }
          // Only a cancelled run (e.g. a queued follow-up already transitioned by queued-run.cancel)
          // is guaranteed to have no running delegated children or restart continuation; other
          // terminal statuses (completed/failed) may still have child work and need whole-thread Stop.
          if (status === "cancelled") {
            return Effect.succeed({
              status: "cancelled" as const,
              queuedOnly: true,
            });
          }
          return stopThere(scope, remote, key, reason).pipe(
            Effect.map((stopStatus) => ({ status: stopStatus, queuedOnly: false })),
          );
        }),
      );
  };

  const confirmRemoteTerminal = Effect.fn("RemoteDelegation.confirmRemoteTerminal")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    timeoutMs: number,
    options?: { readonly queuedOnly?: boolean },
  ) {
    const waited = yield* forwarding.waitForThread(scope, remote.environmentId, {
      threadId: remote.threadId,
      ...(remote.runId === undefined ? {} : { runId: remote.runId }),
      timeoutMs,
      // A cancelled queued follow-up shares the thread with other runs, so only wait for its own run.
      untilDelegatedWorkSettled: options?.queuedOnly !== true,
    });
    if (waited.timedOut) return "running" as const;
    return waited.runId === null || isTerminal(waited.status)
      ? ("terminal" as const)
      : ("running" as const);
  });

  /**
   * The last reply `runId` gave on the task's thread there, which is its
   * result, read whole however long it is. A failed run prefers its error
   * from the activity view over an earlier reply, without taking another run's.
   * Led by a note when its provider reported running another model than it asked for.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    probeSuccess = true,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    // Linked peers read newest first without a cursor, so this scan runs forward. It starts
    // after position 0, the message that started the thread, which no run's reply can precede;
    // older peers refuse -1.
    let afterPosition = 0;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: 50,
        // Keep the first and expected final activity pages whole. A result on a
        // middle page then needs an extra text read after the scan.
        maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
        afterPosition,
      });
      run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
      reply =
        read.items.findLast(
          (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
        ) ?? reply;
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && probeSuccess && !tailProbed) {
        tailProbed = true;
        const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          const tail = yield* forwarding.readThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20_000,
            afterPosition: tailPosition,
          });
          const tailReply = tail.items.findLast(
            (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
          );
          if (!tail.hasMore && tailReply !== undefined) {
            reply = tailReply;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    reply = error ?? reply;
    const executedModel = run?.executedModel ?? undefined;
    if (reply === undefined) return { text: undefined, executedModel };
    let text = reply.text ?? "";
    let textOffset = reply.textTruncated ? (reply.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        itemId: reply.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return {
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      executedModel,
    };
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  type FollowStep = "continue" | "confirmed" | "unconfirmed";

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. Returns `true` only when the remote workload was directly confirmed
   * terminal or stopped on the peer (not on lost link, mode refusal, or repeated defects).
   */
  const follow = (parentThreadId: ThreadId, taskId: NodeId): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId).pipe(
        Effect.tap(noDefect),
        Effect.repeat({ while: (step) => step === "continue" }),
        Effect.map((step) => step === "confirmed"),
        Effect.catchTags({
          OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
            const reason = yield* finalReason(parentThreadId, taskId, error);
            if (reason === undefined) return yield* error;
            // Gone there, or no link to reach it by: nothing left to stop there.
            const { task } = yield* readTask(parentThreadId, taskId);
            const stopCount = task?.remoteChild?.stopCount;
            const fleetix = Option.getOrUndefined(placement);
            const savedClaim = task?.remoteChild?.fleetixClaim;
            const workloadGone = error.code === "thread_not_found" || error.code === "run_not_found";
            if (!workloadGone && savedClaim !== undefined) {
              // No terminal proof when a link/capability is revoked: require Hub acknowledgement
              // before persisting stopped; if placement is disabled, leave recovery open without spinning.
              if (fleetix === undefined || !(yield* fleetix.enabled)) return false;
              const acknowledged = yield* fleetix.releasePersistedClaim(savedClaim, {
                confirmedStopped: false,
              });
              if (!acknowledged) return yield* error;
            }
            yield* complete(parentThreadId, taskId, "failed", reason, "stopped", stopCount);
            return false;
          }),
        }),
        Effect.tapError(() => noDefect),
        Effect.tapDefect(() =>
          Effect.sync(() => {
            defects += 1;
          }),
        ),
        failOnDefect,
        Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return false;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
              return false;
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.catchCause((cause) => Effect.logWarning(cause).pipe(Effect.as(false))),
      );
    });

  /**
   * One wait on the task's thread there; `"confirmed"` only when the remote run
   * ended or an explicit stop succeeded on the peer.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return "unconfirmed" as FollowStep;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      const fleetix = Option.getOrUndefined(placement);
      const hasManagedClaim = remote.fleetixClaim !== undefined;
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key = remote.runId === undefined ? count : `${count}:${remote.runId}`;
        let stopRefused = false;
        const stopOutcome = yield* stopTaskThere(scope, remote, key, undefined, {
          // Parent Stop (`stoppedThere === false` or `status === "interrupted"`) must stop the
          // entire child thread including follow-up work even if the root run already ended.
          stopFollowUps: remote.stoppedThere === false || task.status === "interrupted",
        }).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) => {
            stopRefused = true;
            return Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }).pipe(Effect.as({ status: "refused" as const, queuedOnly: false }));
          }),
        );
        if (hasManagedClaim && (stopRefused || !isTerminal(stopOutcome.status))) {
          // Wait for terminal proof before persisting stoppedThere=true (even after a write-mode
          // refusal, since waitForThread is read-only) so restart still renews the live claim.
          const state = yield* confirmRemoteTerminal(scope, remote, FOLLOW_WAIT_MS, {
            queuedOnly: stopOutcome.queuedOnly,
          });
          if (state !== "terminal") return "continue" as FollowStep;
        }
        if (remote.fleetixClaim !== undefined) {
          // Require Hub release acknowledgement whenever a saved claim exists; if placement is
          // disabled, leave stoppedThere unset without spinning so re-enabling can reconcile it.
          if (fleetix === undefined || !(yield* fleetix.enabled)) {
            return "unconfirmed" as FollowStep;
          }
          const acknowledged = yield* fleetix.releasePersistedClaim(remote.fleetixClaim, {
            confirmedStopped: true,
          });
          if (!acknowledged) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Fleetix claim release was not acknowledged.",
            });
          }
        }
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        const isSettled = yield* settled(parentThreadId, taskId);
        if (!isSettled) return "continue" as FollowStep;
        return (stopRefused && !hasManagedClaim ? "unconfirmed" : "confirmed") as FollowStep;
      }
      if (hasManagedClaim && (task.status === "cancelled" || task.status === "interrupted")) {
        const state = yield* confirmRemoteTerminal(scope, remote, FOLLOW_WAIT_MS);
        return (state === "terminal" ? "confirmed" : "continue") as FollowStep;
      }
      return "unconfirmed" as FollowStep;
    }
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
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
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const waited = yield* forwarding
      .waitForThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        ...(remote.runId === undefined ? {} : { runId: remote.runId }),
        timeoutMs: FOLLOW_WAIT_MS,
        // A thread there whose run ended may still be waiting on its own
        // tasks to wake it for the answer, which a task here waits for too.
        // An older peer ignores this and reports the run alone.
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return "continue" as FollowStep;
    if (waited.timedOut) return "continue" as FollowStep;
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The thread in the linked environment has no run to follow.",
        "ran-out",
      );
      return ((yield* settled(parentThreadId, taskId)) ? "confirmed" : "continue") as FollowStep;
    }
    if (!isTerminal(waited.status)) return "continue" as FollowStep;
    // A later run's answer there may be another open follow-up's, or its restart, which no run id
    // here names; concurrent sends may record here out of their order there. Then this task's
    // answer is its own run's latest restart, the one waited on.
    const sharedThread =
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      ));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    const result = yield* lastReply(
      scope,
      remote,
      resultRun.runId,
      resultRun.status === "failed",
      resultRun.status === "completed",
    );
    yield* complete(
      parentThreadId,
      taskId,
      terminalStatus(resultRun.status),
      result.text ?? noReply,
      "ran-out",
      undefined,
      result.executedModel,
    );
    return ((yield* settled(parentThreadId, taskId)) ? "confirmed" : "continue") as FollowStep;
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<NodeId, { again: boolean }>();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (parentThreadId: ThreadId, taskId: NodeId): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        running.again = true;
        return Effect.succeed(false);
      }
      const state = { again: false };
      following.set(taskId, state);
      return follow(parentThreadId, taskId).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      const there = followScope(scope.thread, remote);
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      const fleetix = Option.getOrUndefined(placement);
      const releaseAfterStop = Effect.fn("RemoteDelegation.releaseAfterStop")(
        function* (
          stopStatus: OrchestratorMcpThreadInterruptResult["status"],
          queuedOnly: boolean,
        ): Effect.fn.Return<boolean> {
          if (remote.fleetixClaim === undefined) return true;
          if (fleetix === undefined) return false;
          if (isTerminal(stopStatus)) {
            return yield* fleetix.releasePersistedClaim(remote.fleetixClaim, {
              confirmedStopped: true,
            });
          }
          // `interrupt_requested` (or `no_active_run` from a replayed stop) does not prove the
          // remote provider exited; let an active follower keep renewing until terminal.
          if (following.has(task.id)) return false;
          const terminal = yield* confirmRemoteTerminal(there, remote, 5_000, {
            queuedOnly,
          }).pipe(
            Effect.map((state) => state === "terminal"),
            Effect.orElseSucceed(() => false),
          );
          const acknowledged = yield* fleetix.releasePersistedClaim(remote.fleetixClaim, {
            confirmedStopped: terminal,
          });
          return terminal && acknowledged;
        },
        Effect.orElseSucceed(() => false),
      );

      if (task.result !== null) {
        // Best effort: the result stands whether or not the stop gets there.
        // Preserve run-scoped stopTaskThere on retries of an already-cancelled task so a queued-run
        // cancel retry does not escalate into a whole-thread Stop with a different receipt operation.
        const stopEffect =
          task.status === "cancelled"
            ? stopTaskThere(there, remote, key, reason)
            : stopThere(there, remote, key, reason).pipe(
                Effect.map((status) => ({ status, queuedOnly: false })),
              );
        yield* stopEffect.pipe(
          Effect.flatMap(({ status: stopStatus, queuedOnly }) =>
            releaseAfterStop(stopStatus, queuedOnly).pipe(
              Effect.flatMap((confirmed) =>
                confirmed
                  ? complete(
                      task.threadId,
                      task.id,
                      terminalStatus(task.status),
                      task.result!,
                      "stopped",
                      remote.stopCount,
                    )
                  : Effect.void,
              ),
            ),
          ),
          Effect.ignoreCause({ log: true }),
        );
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const stopResult = yield* stopTaskThere(there, remote, key, reason).pipe(
        Effect.map(({ status, queuedOnly }) => ({ ok: true as const, status, queuedOnly })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
      );
      const confirmedStop = stopResult.ok
        ? yield* releaseAfterStop(stopResult.status, stopResult.queuedOnly)
        : false;
      const unstopped = stopResult.ok ? undefined : stopResult.error;
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined && (remote.fleetixClaim === undefined || confirmedStop)
          ? "stopped"
          : undefined,
        remote.stopCount,
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId: task.id, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      return read.recentRuns.find((run) => run.runId === remote.runId)?.status ?? null;
    },
    Effect.orElseSucceed(() => null),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop that slips between the two stays owed for the next start.
        yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
          event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        const open = yield* projections.getOpenRemoteDelegatedTasks.pipe(Effect.retry(followRetry));
        const fleetix = Option.getOrUndefined(placement);
        const fleetixEnabled = fleetix !== undefined && (yield* fleetix.enabled);
        yield* Effect.forEach(
          open,
          ({ parentThreadId, taskId }) =>
            Effect.gen(function* () {
              // Skip tasks already owned by a live follower (e.g. when a retried startup scan
              // completes after a new task started) so we never resume & release a duplicate scope.
              if (following.has(taskId)) return;
              const savedClaim = fleetixEnabled
                ? yield* readTask(parentThreadId, taskId).pipe(
                    Effect.map(({ task }) => task?.remoteChild?.fleetixClaim),
                    Effect.catchIf(
                      (error) =>
                        error._tag === "OrchestratorProjectionError" &&
                        typeof error.cause === "object" &&
                        error.cause !== null &&
                        "_tag" in error.cause &&
                        error.cause._tag === "ProjectionStoreThreadNotFoundError",
                      () => Effect.undefined,
                    ),
                    Effect.retry(followRetry),
                  )
                : undefined;
              if (following.has(taskId)) return;
              if (fleetix === undefined || savedClaim === undefined) {
                yield* followOne(parentThreadId, taskId);
                return;
              }
              yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  if (following.has(taskId)) return;
                  const claimScope = yield* Scope.fork(followers);
                  const close = (exit: Exit.Exit<unknown, unknown>) =>
                    Scope.close(claimScope, exit);
                  const handleOutcome = yield* restore(
                    fleetix.resumeClaim(savedClaim).pipe(Scope.provide(claimScope)),
                  ).pipe(Effect.exit);
                  if (Exit.isFailure(handleOutcome)) {
                    yield* close(handleOutcome);
                    return;
                  }
                  const handle = Option.getOrUndefined(handleOutcome.value);
                  if (handle === undefined) {
                    yield* close(Exit.void);
                    yield* followOne(parentThreadId, taskId).pipe(
                      Effect.forkIn(followers, { startImmediately: true }),
                    );
                    return;
                  }
                  if (following.has(taskId)) {
                    handle.detach();
                    yield* close(Exit.void);
                    return;
                  }
                  yield* Effect.gen(function* () {
                    const confirmedStopped = yield* followOne(parentThreadId, taskId);
                    if (confirmedStopped) handle.confirmStopped();
                  }).pipe(
                    Effect.interruptible,
                    Effect.onExit(close),
                    Effect.forkIn(followers, { startImmediately: true }),
                  );
                }),
              );
            }),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({ delegate, followUp, cancel, runStatus, start });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
