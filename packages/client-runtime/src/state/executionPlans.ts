import {
  WS_METHODS,
  type EnvironmentId,
  type ExecutionPlansGetInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

type ProjectTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly projectId: ProjectId };
};

const projectKey = ({ environmentId, input }: ProjectTarget) =>
  JSON.stringify([environmentId, input.projectId]);

function queryRefresh<T>(key: (target: T) => string) {
  const revision = Atom.family((_key: string) => Atom.make(0));
  const trigger = (target: T) => revision(key(target));
  return {
    trigger,
    refresh: (target: T, registry: AtomRegistry.AtomRegistry) =>
      Effect.sync(() => registry.update(trigger(target), (value) => value + 1)),
  };
}

type Runtime<R, E> = Atom.AtomRuntime<EnvironmentRegistry | R, E>;

function createExecutionPlanAtoms<R, E>(runtime: Runtime<R, E>) {
  const serial = {
    scheduler: createAtomCommandScheduler(),
    concurrency: { mode: "serial" as const, key: projectKey },
  };
  const context = queryRefresh(projectKey);
  // Every cursor, page size and mount scope for the project shares this invalidation.
  const list = queryRefresh(projectKey);
  const detail = queryRefresh(
    ({ environmentId, input }: { environmentId: EnvironmentId; input: ExecutionPlansGetInput }) =>
      JSON.stringify([environmentId, input.projectId, input.planId]),
  );
  return {
    context: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:execution-plans:context",
      tag: WS_METHODS.executionPlansContext,
      refreshTrigger: context.trigger,
    }),
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:execution-plans:list",
      tag: WS_METHODS.executionPlansList,
      refreshTrigger: list.trigger,
    }),
    get: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:execution-plans:get",
      tag: WS_METHODS.executionPlansGet,
      refreshTrigger: detail.trigger,
    }),
    check: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-plans:check",
      tag: WS_METHODS.executionPlansCheck,
      ...serial,
    }),
    prepare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-plans:prepare",
      tag: WS_METHODS.executionPlansPrepare,
      ...serial,
      onSettled: list.refresh,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-plans:delete",
      tag: WS_METHODS.executionPlansDelete,
      ...serial,
      onSettled: (target, registry) =>
        Effect.andThen(list.refresh(target, registry), detail.refresh(target, registry)),
    }),
    setDefaults: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:execution-plans:set-defaults",
      tag: WS_METHODS.executionPlansSetDefaults,
      ...serial,
      onSettled: context.refresh,
    }),
  };
}

const runtimes = new WeakMap<object, ReturnType<typeof createExecutionPlanAtoms>>();

function atoms<R, E>(runtime: Runtime<R, E>) {
  const existing = runtimes.get(runtime);
  if (existing) return existing as ReturnType<typeof createExecutionPlanAtoms<R, E>>;
  const created = createExecutionPlanAtoms(runtime);
  runtimes.set(runtime, created);
  return created;
}

export const executionPlanContextQueryAtomFamily = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).context;
export const preparedExecutionPlansQueryAtomFamily = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).list;
export const preparedExecutionPlanQueryAtomFamily = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).get;
export const checkExecutionPlanBindingsCommand = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).check;
export const prepareExecutionPlanCommand = <R, E>(runtime: Runtime<R, E>) => atoms(runtime).prepare;
export const deletePreparedExecutionPlanCommand = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).delete;
export const setExecutionPlanRoleDefaultsCommand = <R, E>(runtime: Runtime<R, E>) =>
  atoms(runtime).setDefaults;

export function hasExecutionPlansCapability(
  serverConfig: { readonly executionPlansV1?: boolean | undefined } | null | undefined,
): boolean {
  return serverConfig?.executionPlansV1 === true;
}
