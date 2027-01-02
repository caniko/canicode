import type {
  EnvironmentId,
  ExecutionPlanGraph,
  ProjectId,
  RoutingContext,
} from "@t3tools/contracts";
import { applyPlanEdit, scanPlan } from "@t3tools/shared/executionPlan";
import { equals } from "effect/Equal";
import { useLayoutEffect, useState, useSyncExternalStore } from "react";

import type { Orientation, PlanEdit, PlanWorkerRequest, PlanWorkerResponse } from "./types";

interface PlanDraftOptions {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  routingContext: RoutingContext;
  orientation: Orientation;
  initialSource: string;
}

interface DraftState extends Pick<PlanWorkerResponse, "viewModel"> {
  source: string;
  revision: number;
  analyzing: boolean;
  stale: boolean;
}

function sourcePatch(
  edit: Exclude<PlanEdit, { type: "replace-source" }>,
  document: ExecutionPlanGraph["document"],
  waves: ExecutionPlanGraph["analysis"]["waves"] | undefined,
) {
  switch (edit.type) {
    case "map-role":
      return { kind: "remap-role", role: edit.role, to: edit.pin ?? edit.role } as const;
    case "refresh-summary":
      return waves && { kind: "refresh-summary" as const, waves };
    case "thread": {
      const thread = document.threads.find(({ id }) => id === edit.id);
      if (!thread) return;
      const { runRole, reviewRole, runModel, reviewModel, ...changes } = edit.patch;
      return {
        kind: "update-thread",
        threadId: edit.id,
        changes: {
          ...changes,
          ...(runModel !== undefined || runRole
            ? { runModel: runModel ?? runRole ?? thread.runRole }
            : {}),
          ...(reviewModel !== undefined || reviewRole
            ? { reviewModel: reviewModel ?? reviewRole ?? thread.reviewRole }
            : {}),
        },
      } as const;
    }
  }
}

export function createPlanDraft(options: PlanDraftOptions) {
  const { environmentId, projectId, initialSource } = options;
  let { orientation, routingContext } = options;
  let state: DraftState = {
    source: initialSource,
    revision: 0,
    viewModel: null,
    analyzing: true,
    stale: true,
  };
  let catalogGeneration = 0;
  let graphCurrent = false;
  let requestId = 0;
  let active: PlanWorkerRequest | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let worker: Worker | undefined;
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) listener();
  }

  // The current draft is the pending job. Never enqueue intermediate source snapshots.
  function flush() {
    if (!listeners.size || active || timer !== undefined) return;
    if (!worker) {
      worker = new Worker(new URL("./plan.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = receive;
      worker.onerror = fail;
    }
    active = {
      requestId,
      environmentId,
      projectId,
      draftRevision: state.revision,
      catalogGeneration,
      orientation,
      source: state.source,
      routingContext,
    };
    worker.postMessage(active, []);
  }

  function schedule(debounce: boolean) {
    requestId++;
    clearTimeout(timer);
    timer = debounce
      ? setTimeout(() => {
          timer = undefined;
          flush();
        }, 120)
      : undefined;
    if (!debounce) flush();
  }

  function receive({ data }: MessageEvent<PlanWorkerResponse>) {
    if (
      !active ||
      data.requestId !== active.requestId ||
      data.environmentId !== environmentId ||
      data.projectId !== projectId ||
      data.draftRevision !== active.draftRevision ||
      data.catalogGeneration !== active.catalogGeneration
    ) {
      return;
    }
    active = undefined;
    if (data.requestId !== requestId) {
      flush();
      return;
    }
    state = {
      ...state,
      viewModel:
        graphCurrent && state.viewModel && data.viewModel
          ? { ...state.viewModel, layout: data.viewModel.layout }
          : data.viewModel,
      analyzing: false,
      stale: false,
    };
    graphCurrent = true;
    notify();
  }

  function fail(event: ErrorEvent) {
    if (event.target !== worker || !active) return;
    worker.terminate();
    worker = undefined;
    const superseded = active.requestId !== requestId;
    active = undefined;
    if (superseded) {
      flush();
      return;
    }
    state = { ...state, analyzing: false, stale: true };
    notify();
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) schedule(false);
    return () => {
      if (!listeners.delete(listener) || listeners.size) return;
      clearTimeout(timer);
      worker?.terminate();
      worker = undefined;
      active = undefined;
    };
  }

  function configure(nextOrientation: Orientation, nextRouting: RoutingContext) {
    const routingChanged = !equals(routingContext, nextRouting);
    if (!routingChanged && orientation === nextOrientation) return;
    if (routingChanged) {
      catalogGeneration++;
      graphCurrent = false;
    }
    routingContext = nextRouting;
    orientation = nextOrientation;
    state = { ...state, analyzing: true, stale: true };
    schedule(false);
    notify();
  }

  function replace(source: string, debounce: boolean) {
    if (source === state.source) return;
    graphCurrent = false;
    state = { ...state, source, revision: state.revision + 1, analyzing: true, stale: true };
    schedule(debounce);
    notify();
  }

  function applyEdit(edit: PlanEdit) {
    if (edit.type === "thread" && edit.baseRevision !== state.revision) return false;
    if (edit.type === "replace-source") {
      replace(edit.source, true);
    } else {
      const graph = graphCurrent ? state.viewModel?.graph : null;
      const document = graph?.document ?? scanPlan(state.source);
      const patch = sourcePatch(edit, document, graph?.analysis.waves);
      if (!patch) return false;
      const result = applyPlanEdit(state.source, document, patch);
      if (!result.ok) return false;
      replace(result.source, false);
    }
    return true;
  }

  return {
    environmentId,
    projectId,
    subscribe,
    getSnapshot: () => state,
    configure,
    applyEdit,
    resetSource: (source = initialSource) => replace(source, false),
  };
}

export function usePlanDraft(options: PlanDraftOptions) {
  const [draft, setDraft] = useState(() => createPlanDraft(options));
  if (draft.environmentId !== options.environmentId || draft.projectId !== options.projectId) {
    setDraft(createPlanDraft(options));
  }
  const { orientation, routingContext } = options;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate worker replies before the new routing or orientation is painted.
  useLayoutEffect(
    () => draft.configure(orientation, routingContext),
    [draft, orientation, routingContext],
  );
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  return {
    ...state,
    graph: state.viewModel?.graph ?? null,
    applyEdit: draft.applyEdit,
    resetSource: draft.resetSource,
  };
}
