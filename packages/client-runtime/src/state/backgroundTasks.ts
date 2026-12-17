import {
  type BackgroundTaskSnapshot,
  type EnvironmentId,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export type BackgroundTask = BackgroundTaskSnapshot & {
  readonly environmentId: EnvironmentId;
  readonly server: string;
};

export function backgroundTaskLabel({ work }: BackgroundTask, m: M) {
  switch (work.operation) {
    case "approve":
      return m(msg("Approve .envrc"));
    case "reload":
      return m(msg("Reload workspace environment"));
    case "export":
      return m(msg("Load workspace environment"));
  }
}

export function backgroundTaskStatus({ work, status }: BackgroundTask, m: M) {
  switch (status) {
    case "running":
      return m(msg("Running"));
    case "cancelling":
      return m(msg("Cancelling…"));
    case "cancelled":
      return work.approvalApplied
        ? m(msg(".envrc was approved. Reload cancelled."))
        : m(msg("Cancelled"));
    case "succeeded":
      return m(msg("Completed"));
    case "failed":
      switch (work.problem) {
        case "changed":
          return m(msg("The file changed. Review .envrc again."));
        case "allow-failed":
          return m(msg("Could not approve .envrc. Review it again before retrying."));
        case "busy":
          return m(msg("Another workspace environment update is running."));
        default:
          return m(msg("The workspace environment failed to load."));
      }
  }
}

export function createBackgroundTaskAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configs: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
) {
  const cancel = createEnvironmentRpcCommand(runtime, {
    label: "background-tasks:cancel",
    tag: WS_METHODS.backgroundTaskCancel,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.taskId]),
    },
  });
  const subscribe = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "background-tasks:list",
    tag: WS_METHODS.subscribeBackgroundTasks,
    idleTtlMs: 0,
  });
  const list = Atom.make((get) => {
    const active: BackgroundTask[] = [];
    const recent: BackgroundTask[] = [];
    let enabled = false;
    let reconnecting = false;
    for (const [environmentId, config] of get(configs)) {
      if (!config.backgroundTasks || !get(cancel.permissionAtom(environmentId))) continue;
      enabled = true;
      const result = get(subscribe({ environmentId, input: {} }));
      if (!AsyncResult.isSuccess(result)) {
        reconnecting = true;
        continue;
      }
      for (const task of result.value) {
        const rows = task.finishedAtMs === undefined ? active : recent;
        rows.push({ ...task, environmentId, server: config.environment.label });
      }
    }
    recent.sort((a, b) => (b.finishedAtMs ?? 0) - (a.finishedAtMs ?? 0));
    return { enabled, reconnecting, active, recent };
  });
  return { list, cancel };
}

export function workspaceTaskState(
  tasks: { readonly active: readonly BackgroundTask[]; readonly recent: readonly BackgroundTask[] },
  environmentId: EnvironmentId | null,
  cwd?: string,
  canonicalCwd?: string,
) {
  const matches = (task: BackgroundTask) =>
    task.environmentId === environmentId &&
    cwd !== undefined &&
    (task.work.cwd === cwd ||
      task.work.canonicalCwd === (canonicalCwd ?? cwd) ||
      (task.work.operation === "export" && task.work.providerRoot === (canonicalCwd ?? cwd)));
  return { active: tasks.active.filter(matches), latest: tasks.recent.find(matches) };
}
