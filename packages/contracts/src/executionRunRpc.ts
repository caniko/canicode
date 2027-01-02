import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";
import { PlanThreadId } from "./executionPlan.ts";
import {
  ExecutionPlansContextInput,
  ExecutionPlansListInput,
  ExecutionPlansListResult,
  ExecutionPlansPrepareInput,
} from "./executionPlanRpc.ts";
import {
  ExecutionRun,
  ExecutionRunId,
  ExecutionRunSummary,
  PolicyCommissioningReport,
} from "./executionRun.ts";

export const ExecutionRunsStartInput = Schema.Struct({
  projectId: ProjectId,
  requestId: ExecutionPlansPrepareInput.fields.requestId,
  preparedPlanId: ExecutionRun.fields.preparedPlanId,
  baseBranchRef: ExecutionRun.fields.baseBranchRef,
  maxConcurrency: ExecutionRun.fields.maxConcurrency,
  expectedRolesRevision: ExecutionPlansPrepareInput.fields.expectedRolesRevision,
  expectedPolicySnapshot: ExecutionPlansPrepareInput.fields.expectedPolicySnapshot,
});
export type ExecutionRunsStartInput = typeof ExecutionRunsStartInput.Type;

export const ExecutionRunsStartResult = Schema.Struct({ run: ExecutionRun });
export type ExecutionRunsStartResult = typeof ExecutionRunsStartResult.Type;

export const ExecutionRunsGetInput = Schema.Struct({ projectId: ProjectId, runId: ExecutionRunId });
export type ExecutionRunsGetInput = typeof ExecutionRunsGetInput.Type;

export const ExecutionRunsGetResult = Schema.Struct({ run: Schema.NullOr(ExecutionRun) });
export type ExecutionRunsGetResult = typeof ExecutionRunsGetResult.Type;

export const ExecutionRunsListInput = ExecutionPlansListInput;
export type ExecutionRunsListInput = typeof ExecutionRunsListInput.Type;

export const ExecutionRunsListResult = Schema.Struct({
  runs: Schema.Array(ExecutionRunSummary).check(Schema.isMaxLength(25)),
  nextCursor: ExecutionPlansListResult.fields.nextCursor,
});
export type ExecutionRunsListResult = typeof ExecutionRunsListResult.Type;

export const ExecutionRunsPauseInput = Schema.Struct({
  ...ExecutionRunsGetInput.fields,
  expectedRevision: ExecutionRun.fields.revision,
});
export type ExecutionRunsPauseInput = typeof ExecutionRunsPauseInput.Type;

export const ExecutionRunsPauseResult = ExecutionRunsStartResult;
export type ExecutionRunsPauseResult = typeof ExecutionRunsPauseResult.Type;

export const ExecutionRunsResumeInput = ExecutionRunsPauseInput;
export type ExecutionRunsResumeInput = typeof ExecutionRunsResumeInput.Type;

export const ExecutionRunsResumeResult = ExecutionRunsStartResult;
export type ExecutionRunsResumeResult = typeof ExecutionRunsResumeResult.Type;

export const ExecutionRunsCancelInput = ExecutionRunsPauseInput;
export type ExecutionRunsCancelInput = typeof ExecutionRunsCancelInput.Type;

export const ExecutionRunsCancelResult = ExecutionRunsStartResult;
export type ExecutionRunsCancelResult = typeof ExecutionRunsCancelResult.Type;

export const ExecutionRunsRetryNodeInput = Schema.Struct({
  ...ExecutionRunsPauseInput.fields,
  planThreadId: PlanThreadId,
});
export type ExecutionRunsRetryNodeInput = typeof ExecutionRunsRetryNodeInput.Type;

export const ExecutionRunsRetryNodeResult = ExecutionRunsStartResult;
export type ExecutionRunsRetryNodeResult = typeof ExecutionRunsRetryNodeResult.Type;

export const ExecutionRunsEventsInput = Schema.Struct({
  ...ExecutionRunsGetInput.fields,
  afterRevision: Schema.optionalKey(ExecutionRun.fields.revision),
});
export type ExecutionRunsEventsInput = typeof ExecutionRunsEventsInput.Type;

/** One stream item per revision. Without a cursor, the first item includes all nodes. */
export const ExecutionRunsEventsResult = Schema.Struct({
  run: ExecutionRunSummary,
  changedNodes: ExecutionRun.fields.nodes,
}).check(
  Schema.makeFilter(
    ({ run, changedNodes }) => {
      let count = 0;
      for (const id in changedNodes) {
        if (Object.hasOwn(changedNodes, id) && ++count > run.nodeCount) return false;
      }
      return true;
    },
    { expected: "no more changed nodes than the run's nodeCount" },
  ),
);
export type ExecutionRunsEventsResult = typeof ExecutionRunsEventsResult.Type;

export const ExecutionPlansCommissioningInput = ExecutionPlansContextInput;
export type ExecutionPlansCommissioningInput = typeof ExecutionPlansCommissioningInput.Type;

export const ExecutionPlansCommissioningResult = PolicyCommissioningReport;
export type ExecutionPlansCommissioningResult = typeof ExecutionPlansCommissioningResult.Type;
