import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { CompiledExecutionPlan, PlanThreadId, ReviewPolicy } from "./executionPlan.ts";

export const ExecutionRunId = TrimmedNonEmptyString.pipe(Schema.brand("ExecutionRunId"));
export type ExecutionRunId = typeof ExecutionRunId.Type;

export const ExecutionRunStatus = Schema.Literals([
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export type ExecutionRunStatus = typeof ExecutionRunStatus.Type;

export const ExecutionNodeStatus = Schema.Literals([
  "pending",
  "assembling",
  "running",
  "verifying_diff",
  "reviewing",
  "fixing",
  "handoff",
  "passed",
  "failed",
  "blocked",
  "cancelled",
]);
export type ExecutionNodeStatus = typeof ExecutionNodeStatus.Type;

const handoffMaxWords = CompiledExecutionPlan.fields.handoffMaxWords.literal;

export const HandoffManifest = Schema.Struct({
  threadId: PlanThreadId,
  continuationIndex: NonNegativeInt,
  wordCount: NonNegativeInt.check(Schema.isLessThanOrEqualTo(handoffMaxWords)),
  summary: Schema.String,
  changedFiles: Schema.Array(Schema.String),
  verificationResults: Schema.String,
  remainingWork: Schema.String,
  createdAt: IsoDateTime,
}).check(
  Schema.makeFilter(
    ({ wordCount, summary, verificationResults, remainingWork }) => {
      // File paths are metadata, not handoff prose.
      const word = /\S+/g;
      let count = 0;
      for (const text of [summary, verificationResults, remainingWork]) {
        while (word.test(text)) {
          if (++count > wordCount) return false;
        }
      }
      return count === wordCount;
    },
    { expected: "wordCount to match the words in summary, verificationResults and remainingWork" },
  ),
);
export type HandoffManifest = typeof HandoffManifest.Type;

export const ExecutionRunNodeState = Schema.Struct({
  planThreadId: PlanThreadId,
  status: ExecutionNodeStatus,
  attempt: NonNegativeInt,
  fixCyclesUsed: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(ReviewPolicy.fields.maxFixCycles.literal),
  ),
  runtimeThreadId: Schema.NullOr(ThreadId),
  reviewerThreadId: Schema.NullOr(ThreadId),
  worktreePath: Schema.NullOr(Schema.String),
  baseRefSha: Schema.NullOr(Schema.String),
  headCommitSha: Schema.NullOr(Schema.String),
  peakTokensObserved: NonNegativeInt,
  handoffs: Schema.Array(HandoffManifest),
  diffViolations: Schema.Array(Schema.String),
  blockingReason: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
}).check(
  Schema.makeFilter(
    ({ planThreadId, handoffs }) => handoffs.every(({ threadId }) => threadId === planThreadId),
    { expected: "handoffs for this plan thread" },
  ),
);
export type ExecutionRunNodeState = typeof ExecutionRunNodeState.Type;

const runMetadata = {
  id: ExecutionRunId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  preparedPlanId: TrimmedNonEmptyString,
  baseBranchRef: GitRefName,
  maxConcurrency: PositiveInt.check(Schema.isLessThanOrEqualTo(16)),
  status: ExecutionRunStatus,
  revision: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
};

export const ExecutionRun = Schema.Struct({
  ...runMetadata,
  // A filtered record key would silently discard malformed entries before this check.
  nodes: Schema.Record(Schema.String, ExecutionRunNodeState).pipe(
    Schema.refine(
      (nodes): nodes is Readonly<Record<PlanThreadId, ExecutionRunNodeState>> => {
        for (const id in nodes) {
          if (nodes[id]?.planThreadId !== id) return false;
        }
        return true;
      },
      { expected: "each node keyed by its plan thread ID" },
    ),
  ),
});
export type ExecutionRun = typeof ExecutionRun.Type;

export const ExecutionRunSummary = Schema.Struct({
  ...runMetadata,
  nodeCount: NonNegativeInt,
});
export type ExecutionRunSummary = typeof ExecutionRunSummary.Type;

const commissioningProfile = Schema.Struct({
  available: Schema.Boolean,
  model: Schema.NullOr(Schema.String),
  efforts: Schema.Array(Schema.String),
  reason: Schema.NullOr(Schema.String),
});

export const PolicyCommissioningReport = Schema.Struct({
  policyPackId: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  commissioned: Schema.Boolean,
  routingMode: Schema.NullOr(Schema.String),
  modelSlugMismatches: Schema.Array(Schema.String),
  readOnlyProfile: commissioningProfile,
  scopedProfile: commissioningProfile,
});
export type PolicyCommissioningReport = typeof PolicyCommissioningReport.Type;
