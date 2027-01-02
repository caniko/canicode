import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  PlanId,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  CompiledThread,
  ExecutionPlanGraph,
  ModelRolePins,
  ParseDiagnostic,
  PlanningPromptConfig,
  PlanThreadId,
  PreparedPlan,
  PreparedPlanSummary,
  RoutingContext,
} from "./executionPlan.ts";

export const ExecutionPlansContextInput = Schema.Struct({ projectId: ProjectId });
export type ExecutionPlansContextInput = typeof ExecutionPlansContextInput.Type;

export const ExecutionPlansContextResult = Schema.Struct({
  environmentId: EnvironmentId,
  routing: RoutingContext,
  planningPrompt: PlanningPromptConfig,
});
export type ExecutionPlansContextResult = typeof ExecutionPlansContextResult.Type;

const pageSize = 25;
export const ExecutionPlansListInput = Schema.Struct({
  projectId: ProjectId,
  cursor: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(pageSize))),
});
export type ExecutionPlansListInput = typeof ExecutionPlansListInput.Type;

export const ExecutionPlansListResult = Schema.Struct({
  plans: Schema.Array(PreparedPlanSummary).check(Schema.isMaxLength(pageSize)),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type ExecutionPlansListResult = typeof ExecutionPlansListResult.Type;

export const ExecutionPlansGetInput = Schema.Struct({ projectId: ProjectId, planId: PlanId });
export type ExecutionPlansGetInput = typeof ExecutionPlansGetInput.Type;

export const ExecutionPlansGetResult = Schema.Struct({ plan: Schema.NullOr(PreparedPlan) });
export type ExecutionPlansGetResult = typeof ExecutionPlansGetResult.Type;

export const BindingCheckResult = Schema.Struct({
  threadId: PlanThreadId,
  run: CompiledThread.fields.run,
  review: CompiledThread.fields.review,
});
export type BindingCheckResult = typeof BindingCheckResult.Type;

const threadBindings = Schema.Array(BindingCheckResult).check(
  Schema.makeFilter(
    (bindings) => {
      if (bindings.length < 2) return true;
      const seen = new Set<PlanThreadId>();
      for (const { threadId } of bindings) {
        if (seen.has(threadId)) return false;
        seen.add(threadId);
      }
      return true;
    },
    { expected: "at most one binding per thread" },
  ),
);

export const ExecutionPlansCheckInput = Schema.Struct({
  projectId: ProjectId,
  source: Schema.String,
  sourceThreadId: Schema.optionalKey(ThreadId),
});
export type ExecutionPlansCheckInput = typeof ExecutionPlansCheckInput.Type;

export const ExecutionPlansCheckResult = Schema.Struct({
  graph: Schema.NullOr(ExecutionPlanGraph),
  diagnostics: Schema.Array(ParseDiagnostic),
  bindings: threadBindings,
  rolesRevision: RoutingContext.fields.rolesRevision,
  policySnapshot: RoutingContext.fields.policySnapshot,
});
export type ExecutionPlansCheckResult = typeof ExecutionPlansCheckResult.Type;

export const ExecutionPlansPrepareInput = Schema.Struct({
  ...ExecutionPlansCheckInput.fields,
  requestId: TrimmedNonEmptyString,
  expectedRolesRevision: ExecutionPlansCheckResult.fields.rolesRevision,
  expectedPolicySnapshot: ExecutionPlansCheckResult.fields.policySnapshot,
  expectedBindings: threadBindings,
});
export type ExecutionPlansPrepareInput = typeof ExecutionPlansPrepareInput.Type;

export const ExecutionPlansPrepareResult = Schema.Struct({
  plan: Schema.NullOr(PreparedPlan),
  diagnostics: Schema.Array(ParseDiagnostic),
});
export type ExecutionPlansPrepareResult = typeof ExecutionPlansPrepareResult.Type;

export const ExecutionPlansDeleteInput = ExecutionPlansGetInput;
export type ExecutionPlansDeleteInput = typeof ExecutionPlansDeleteInput.Type;

export const ExecutionPlansDeleteResult = Schema.Struct({ deleted: Schema.Boolean });
export type ExecutionPlansDeleteResult = typeof ExecutionPlansDeleteResult.Type;

export const ExecutionPlansSetDefaultsInput = Schema.Struct({
  projectId: ProjectId,
  expectedRevision: RoutingContext.fields.rolesRevision,
  defaults: ModelRolePins,
});
export type ExecutionPlansSetDefaultsInput = typeof ExecutionPlansSetDefaultsInput.Type;

export const ExecutionPlansSetDefaultsResult = Schema.Struct({
  rolesRevision: RoutingContext.fields.rolesRevision,
  defaults: ModelRolePins,
});
export type ExecutionPlansSetDefaultsResult = typeof ExecutionPlansSetDefaultsResult.Type;

export class ExecutionPlanStaleResolutionError extends Schema.TaggedError<ExecutionPlanStaleResolutionError>()(
  "ExecutionPlanStaleResolutionError",
  {
    reason: Schema.Literals(["rolesRevision", "policySnapshot", "bindings"]),
    detail: Schema.String,
  },
) {}
