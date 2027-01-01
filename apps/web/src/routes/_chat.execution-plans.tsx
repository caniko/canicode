import { createFileRoute } from "@tanstack/react-router";

import { ExecutionPlanPage } from "../components/executionPlan/ExecutionPlanPage";

export interface ExecutionPlansSearch {
  env?: string | undefined;
  project?: string | undefined;
  importToken?: string | undefined;
  prepared?: string | undefined;
}

function param(value: unknown) {
  // Truncating a scope or opaque token could select a different project or snapshot.
  return typeof value === "string" && value.trim() ? value : undefined;
}

export const Route = createFileRoute("/_chat/execution-plans")({
  validateSearch: (raw: Record<string, unknown>): ExecutionPlansSearch => ({
    env: param(raw.env),
    project: param(raw.project),
    importToken: param(raw.importToken),
    prepared: param(raw.prepared),
  }),
  component: ExecutionPlanPage,
});
