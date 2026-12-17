import {
  type EnvironmentId,
  type WorkspaceEnvironmentReloadInput,
  type WorkspaceEnvironmentSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createAtomCommandScheduler, createEnvironmentRpcCommand } from "./runtime.ts";

interface WorkspaceEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly input: WorkspaceEnvironmentReloadInput;
}

export interface WorkspaceEnvironmentStatusState {
  readonly snapshot: WorkspaceEnvironmentSnapshot | null;
  readonly loading: boolean;
  readonly error: Cause.Cause<unknown> | null;
}

const emptyStatus: WorkspaceEnvironmentStatusState = {
  snapshot: null,
  loading: false,
  error: null,
};

const statusKey = ({ environmentId, input }: WorkspaceEnvironmentTarget) =>
  JSON.stringify([environmentId, input.cwd, input.providerRoot ?? "", input.threadId ?? null]);

export function createWorkspaceEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const statusAtoms = Atom.family((_key: string) =>
    Atom.make(emptyStatus).pipe(Atom.setIdleTTL(5 * 60_000)),
  );
  const status = (target: WorkspaceEnvironmentTarget) => statusAtoms(statusKey(target));
  const writes = Atom.family((_key: string) => Atom.make(0).pipe(Atom.setIdleTTL(5 * 60_000)));
  const mutation = {
    concurrency: {
      mode: "singleFlight" as const,
      key: ({ environmentId, input }: WorkspaceEnvironmentTarget) =>
        JSON.stringify([environmentId, input]),
    },
    onStart: (target: WorkspaceEnvironmentTarget, registry: AtomRegistry.AtomRegistry) => {
      const revision = writes(statusKey(target));
      registry.update(revision, (value) => value + 1);
      return registry.get(revision);
    },
    onSuccess: (
      target: WorkspaceEnvironmentTarget,
      registry: AtomRegistry.AtomRegistry,
      snapshot: WorkspaceEnvironmentSnapshot,
      started: number | undefined,
    ) =>
      Effect.sync(() => {
        const revision = writes(statusKey(target));
        if (started !== registry.get(revision)) return;
        registry.update(revision, (value) => value + 1);
        if (!snapshot.cancelled)
          registry.set(status(target), { snapshot, loading: false, error: null });
      }),
  };
  const lifecycle = {
    scheduler: createAtomCommandScheduler(),
    concurrency: { mode: "serial" as const, key: statusKey },
    onStart: (target: WorkspaceEnvironmentTarget, registry: AtomRegistry.AtomRegistry) => {
      registry.update(status(target), (current) => ({ ...current, loading: true, error: null }));
      return registry.get(writes(statusKey(target)));
    },
    onSuccess: (
      target: WorkspaceEnvironmentTarget,
      registry: AtomRegistry.AtomRegistry,
      snapshot: WorkspaceEnvironmentSnapshot,
      started: number | undefined,
    ) =>
      Effect.sync(() => {
        if (registry.get(writes(statusKey(target))) === started)
          registry.set(status(target), { snapshot, loading: false, error: null });
        else registry.update(status(target), (current) => ({ ...current, loading: false }));
      }),
    onSettled: (
      target: WorkspaceEnvironmentTarget,
      registry: AtomRegistry.AtomRegistry,
      exit: Exit.Exit<WorkspaceEnvironmentSnapshot, unknown>,
    ) =>
      Exit.isFailure(exit)
        ? Effect.sync(() => {
            registry.update(status(target), (current) => ({
              ...current,
              loading: false,
              error: Cause.hasInterruptsOnly(exit.cause) ? current.error : exit.cause,
            }));
          })
        : Effect.void,
  };
  return {
    statusAtom: (target: WorkspaceEnvironmentTarget): Atom.Atom<WorkspaceEnvironmentStatusState> =>
      status(target),
    getWorkspaceEnvironmentStatusCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace-environment:get-status",
      tag: WS_METHODS.workspaceEnvironmentGetStatus,
      ...lifecycle,
    }),
    reloadWorkspaceEnvironmentCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace-environment:reload",
      tag: WS_METHODS.workspaceEnvironmentReload,
      ...mutation,
    }),
    approveWorkspaceEnvironmentCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workspace-environment:approve",
      tag: WS_METHODS.workspaceEnvironmentApprove,
      ...mutation,
    }),
  };
}
