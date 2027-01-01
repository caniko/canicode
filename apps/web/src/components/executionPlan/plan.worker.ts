import { parsePlanDocument } from "@t3tools/shared/executionPlan";

import { layoutPlan } from "./layout";
import type { PlanWorkerRequest, PlanWorkerResponse } from "./types";

function analyze(source: string, context: PlanWorkerRequest["routingContext"]) {
  const { document, analysis, diagnostics, routes } = parsePlanDocument(source, context);
  // Keep the solver's reachability maps and other scratch data off the worker wire.
  const { edges, waves, criticalPath, maxParallelism, initialFrontier } = analysis;
  return {
    graph: { document, analysis: { edges, waves, criticalPath, maxParallelism, initialFrontier } },
    diagnostics,
    assignments: Object.fromEntries(routes),
    ready: !diagnostics.some(({ severity }) => severity === "error"),
  };
}

let previous: PlanWorkerResponse | undefined;

self.onmessage = ({ data }: MessageEvent<PlanWorkerRequest>) => {
  const { source, routingContext, orientation, ...job } = data;
  let response: PlanWorkerResponse;
  try {
    const preview =
      previous?.environmentId === job.environmentId &&
      previous.projectId === job.projectId &&
      previous.draftRevision === job.draftRevision &&
      previous.catalogGeneration === job.catalogGeneration
        ? previous.viewModel
        : analyze(source, routingContext);
    response = {
      ...job,
      viewModel: preview?.graph
        ? { ...preview, layout: layoutPlan(preview.graph, orientation) }
        : null,
    };
  } catch {
    // Incomplete Markdown must still release the draft's single in-flight slot.
    response = { ...job, viewModel: null };
  }
  previous = response;
  self.postMessage(response, { transfer: [] });
};
