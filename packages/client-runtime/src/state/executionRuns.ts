import {
  WS_METHODS,
  type EnvironmentId,
  type ExecutionRunNodeState,
  ExecutionRunsEventsInput,
  type ExecutionRunsEventsResult,
  ExecutionRunsGetInput,
  ExecutionRunsListInput,
  type PlanThreadId,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { subscribe } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

type Runtime<R, E> = Atom.AtomRuntime<EnvironmentRegistry | R, E>;
type Target<Input = { readonly projectId: ProjectId }> = {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
};

const projectKey = ({ environmentId, input }: Target) =>
  JSON.stringify([environmentId, input.projectId]);

function subscribeToRun(input: ExecutionRunsEventsInput) {
  return Stream.unwrap(
    Effect.map(EnvironmentSupervisor, (supervisor) => {
      // One accumulator per subscription, retained when the session changes.
      const revisions = new Map<PlanThreadId, number>();
      return subscribe(WS_METHODS.executionRunsEvents, input).pipe(
        Stream.filter(
          ({ run }) =>
            run.environmentId === supervisor.target.environmentId &&
            run.projectId === input.projectId &&
            run.id === input.runId &&
            (input.afterRevision === undefined || run.revision > input.afterRevision),
        ),
        // The wire sequence is run.revision. A late delta can fill a gap for
        // one node without reverting the summary or another, newer node.
        Stream.scan(
          (): ExecutionRunsEventsResult | undefined => undefined,
          (previous, event) => {
            const { revision } = event.run;
            if (previous?.run.revision === revision) return previous;
            let nodes: Record<PlanThreadId, ExecutionRunNodeState> | undefined;
            for (const node of Object.values(event.changedNodes)) {
              const id = node.planThreadId;
              if ((revisions.get(id) ?? -1) >= revision) continue;
              revisions.set(id, revision);
              if (previous) {
                nodes ??= { ...previous.changedNodes };
                nodes[id] = node;
              }
            }
            if (!previous) return event;
            const run = revision > previous.run.revision ? event.run : previous.run;
            if (!nodes && run === previous.run) return previous;
            return { run, changedNodes: nodes ?? previous.changedNodes };
          },
        ),
        Stream.filter((event) => event !== undefined),
        Stream.changesWith((a, b) => a === b),
      );
    }),
  );
}

// The runtime keys families by JSON. Decode into schema field order so the
// caller's object construction order cannot split a cache or subscription.
function keyedByInput<Input, Args extends unknown[], A>(
  schema: Schema.Decoder<Input>,
  family: (target: Target<Input>, ...args: Args) => A,
) {
  const normalize = Schema.decodeSync(schema);
  return ({ environmentId, input }: Target<Input>, ...args: Args) =>
    family({ environmentId, input: normalize(input) }, ...args);
}

function createExecutionRunAtoms<R, E>(runtime: Runtime<R, E>) {
  const listRevision = Atom.family((_key: string) => Atom.make(0));
  const detailRevision = Atom.family((_key: string) => Atom.make(0));
  const listTrigger = (target: Target) => listRevision(projectKey(target));
  const detailTrigger = ({ environmentId, input }: Target<ExecutionRunsGetInput>) =>
    detailRevision(JSON.stringify([environmentId, input.projectId, input.runId]));

  // Start has no run id. Share its project queue with all subsequent controls.
  const serial = {
    scheduler: createAtomCommandScheduler(),
    concurrency: { mode: "serial" as const, key: projectKey },
  };
  function refresh(
    target: Target,
    registry: AtomRegistry.AtomRegistry,
    runId?: ExecutionRunsGetInput["runId"],
  ) {
    return Effect.sync(() => {
      registry.update(listTrigger(target), (n) => n + 1);
      if (runId !== undefined) {
        const { environmentId, input } = target;
        const { projectId } = input;
        registry.update(
          detailTrigger({ environmentId, input: { projectId, runId } }),
          (n) => n + 1,
        );
      }
    });
  }
  const control = {
    ...serial,
    onSettled: (target: Target<ExecutionRunsGetInput>, registry: AtomRegistry.AtomRegistry) =>
      refresh(target, registry, target.input.runId),
  };

  return {
    get: keyedByInput(
      ExecutionRunsGetInput,
      createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "environment-data:execution-runs:get",
        tag: WS_METHODS.executionRunsGet,
        refreshTrigger: detailTrigger,
      }),
    ),
    list: keyedByInput(
      ExecutionRunsListInput,
      createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "environment-data:execution-runs:list",
        tag: WS_METHODS.executionRunsList,
        refreshTrigger: listTrigger,
      }),
    ),
    commissioning: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:execution-plans:commissioning",
      tag: WS_METHODS.executionPlansCommissioning,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-runs:start",
      tag: WS_METHODS.executionRunsStart,
      ...serial,
      onSettled: (target, registry, exit) =>
        refresh(target, registry, exit._tag === "Success" ? exit.value.run.id : undefined),
    }),
    pause: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-runs:pause",
      tag: WS_METHODS.executionRunsPause,
      ...control,
    }),
    resume: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-runs:resume",
      tag: WS_METHODS.executionRunsResume,
      ...control,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-runs:cancel",
      tag: WS_METHODS.executionRunsCancel,
      ...control,
    }),
    retryNode: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-runs:retry-node",
      tag: WS_METHODS.executionRunsRetryNode,
      ...control,
    }),
    events: keyedByInput(
      ExecutionRunsEventsInput,
      createEnvironmentSubscriptionAtomFamily(runtime, {
        label: "environment-data:execution-runs:events",
        subscribe: subscribeToRun,
      }),
    ),
  };
}

const runtimes = new WeakMap<object, ReturnType<typeof createExecutionRunAtoms>>();

function atoms<R, E>(runtime: Runtime<R, E>) {
  const existing = runtimes.get(runtime);
  if (existing) return existing as ReturnType<typeof createExecutionRunAtoms<R, E>>;
  const created = createExecutionRunAtoms(runtime);
  runtimes.set(runtime, created);
  return created;
}

export const executionRunQueryAtomFamily = <R, E>(runtime: Runtime<R, E>) => atoms(runtime).get;
export const executionRunsListQueryAtomFamily = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).list;
export const executionPlanCommissioningQueryAtomFamily = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).commissioning;
export const startExecutionRunCommand = <R, E>(runtime: Runtime<R, E>) => atoms(runtime).start;
export const pauseExecutionRunCommand = <R, E>(runtime: Runtime<R, E>) => atoms(runtime).pause;
export const resumeExecutionRunCommand = <R, E>(runtime: Runtime<R, E>) => atoms(runtime).resume;
export const cancelExecutionRunCommand = <R, E>(runtime: Runtime<R, E>) => atoms(runtime).cancel;
export const retryExecutionRunNodeCommand = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).retryNode;
export const executionRunEventsSubscriptionAtomFamily = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).events;

export function hasExecutionRunsCapability(
  serverConfig: { readonly executionRunsV1?: boolean | undefined } | null | undefined,
): boolean {
  return serverConfig?.executionRunsV1 === true;
}
