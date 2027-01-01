import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PlanId,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderOptionDescriptor, ProviderOptionSelection } from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const PlanThreadId = Schema.String.check(
  Schema.isPattern(/^(?:T0|T[1-9][0-9]{0,8}|SI[1-9][0-9]{0,4}|FINAL)$/),
).pipe(Schema.brand("PlanThreadId"));
export type PlanThreadId = typeof PlanThreadId.Type;

export const ThreadKind = Schema.Literals(["contract", "micro", "merge", "gate"]);
export type ThreadKind = typeof ThreadKind.Type;

export const ModelRoleId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/),
  Schema.makeFilter((id) => id !== "proto" && id !== "constructor" && id !== "prototype", {
    expected: "a non-reserved model role ID",
  }),
).pipe(Schema.brand("ModelRoleId"));
export type ModelRoleId = typeof ModelRoleId.Type;

export const BUILTIN_MODEL_ROLES = [
  ModelRoleId.make("contract_architect"),
  ModelRoleId.make("worker_standard"),
  ModelRoleId.make("worker_complex"),
  ModelRoleId.make("reviewer_standard"),
  ModelRoleId.make("reviewer_adversarial"),
  ModelRoleId.make("integrator"),
] as const;

export const ModelHint = Schema.Struct({
  raw: Schema.String,
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(ModelRoleId),
});
export type ModelHint = typeof ModelHint.Type;

/** Provider instance, full model slug, effort choice ID (not the display label). */
export const Pin = Schema.Tuple([ProviderInstanceId, TrimmedNonEmptyString, TrimmedNonEmptyString]);
export type Pin = typeof Pin.Type;

export const BudgetConfig = Schema.Struct({
  window: PositiveInt,
  ceiling: PositiveInt,
  target: PositiveInt,
  handoff: PositiveInt,
  stop: PositiveInt,
}).check(
  Schema.makeFilter(
    ({ window, ceiling, target, handoff, stop }) =>
      target < handoff && handoff < stop && stop < ceiling && ceiling <= window,
    { expected: "0 < target < handoff < stop < ceiling <= window" },
  ),
);
export type BudgetConfig = typeof BudgetConfig.Type;

export const DEFAULT_BUDGET = BudgetConfig.make({
  window: 272000,
  ceiling: 258000,
  target: 150000,
  handoff: 180000,
  stop: 200000,
});

export const ModelRoleAssignment = Schema.Struct({
  role: ModelRoleId,
  source: Schema.Literals(["workspace", "plan", "thread"]),
  selection: ModelSelection,
  effort: TrimmedNonEmptyString,
  freshContext: Schema.Literal(true),
});
export type ModelRoleAssignment = typeof ModelRoleAssignment.Type;

const threadFields = {
  id: PlanThreadId,
  displayLabel: Schema.String,
  title: Schema.String,
  kind: ThreadKind,
  section: Schema.Literals(["B", "C", "D", "E"]),
  dependsOn: Schema.Array(PlanThreadId),
  ownedFiles: Schema.Array(Schema.String),
  readOnlyRefs: Schema.Array(Schema.String),
  estPeakContext: NonNegativeInt,
  runWhy: Schema.String,
  reviewWhy: Schema.String,
  prompt: Schema.String,
};

export const ThreadNode = Schema.Struct({
  ...threadFields,
  declaredWave: Schema.NullOr(NonNegativeInt),
  runRole: ModelRoleId,
  reviewRole: ModelRoleId,
  runHint: Schema.optionalKey(ModelHint),
  reviewHint: Schema.optionalKey(ModelHint),
  runModel: Schema.optionalKey(Pin),
  reviewModel: Schema.optionalKey(Pin),
  reviewFresh: Schema.Boolean,
});
export type ThreadNode = typeof ThreadNode.Type;

/** Half-open UTF-16 offsets into the original source, with a one-based start line. */
export const SourceSpan = Schema.Struct({
  start: NonNegativeInt,
  end: NonNegativeInt,
  line: PositiveInt,
}).check(Schema.makeFilter(({ start, end }) => start <= end, { expected: "start <= end" }));
export type SourceSpan = typeof SourceSpan.Type;

export const ThreadSourceMap = Schema.Struct({
  section: SourceSpan,
  header: SourceSpan,
  metadata: SourceSpan,
  prompt: SourceSpan,
  fields: Schema.Record(Schema.String, SourceSpan),
});
export type ThreadSourceMap = typeof ThreadSourceMap.Type;

export const ParseDiagnosticCode = Schema.Literals([
  "format",
  "incomplete",
  "limit",
  "duplicate_id",
  "dependency",
  "cycle",
  "stage",
  "ownership",
  "glob",
  "conflict",
  "budget",
  "summary",
  "role",
  "effort",
  "fresh",
  "policy",
  "stale",
]);
export type ParseDiagnosticCode = typeof ParseDiagnosticCode.Type;

export const ParseDiagnostic = Schema.Struct({
  code: ParseDiagnosticCode,
  severity: Schema.Literals(["error", "warning"]),
  line: PositiveInt,
  column: PositiveInt,
  threadId: Schema.optionalKey(PlanThreadId),
  relatedIds: Schema.optionalKey(Schema.Array(PlanThreadId)),
  field: Schema.optionalKey(Schema.String),
  message: Schema.String,
  fix: Schema.String,
});
export type ParseDiagnostic = typeof ParseDiagnostic.Type;

export const ModelRolePins = Schema.Array(Schema.Struct({ role: ModelRoleId, pin: Pin })).check(
  Schema.makeFilter(
    (pins) => {
      const seen = new Set<ModelRoleId>();
      for (const { role } of pins) {
        if (seen.has(role)) return false;
        seen.add(role);
      }
      return true;
    },
    { expected: "at most one pin per role" },
  ),
);
export type ModelRolePins = typeof ModelRolePins.Type;

export const PlanDocument = Schema.Struct({
  title: Schema.String,
  budget: BudgetConfig,
  roles: ModelRolePins,
  threads: Schema.Array(ThreadNode),
  sourceMap: Schema.Struct({
    sectionA: SourceSpan,
    // Source order preserves both locations when IDs collide.
    threads: Schema.Array(ThreadSourceMap),
  }),
}).check(
  Schema.makeFilter(({ threads, sourceMap }) => threads.length === sourceMap.threads.length, {
    expected: "one source map per thread",
  }),
);
export type PlanDocument = typeof PlanDocument.Type;

export const GraphAnalysis = Schema.Struct({
  edges: Schema.Array(Schema.Struct({ from: PlanThreadId, to: PlanThreadId })),
  waves: Schema.Array(Schema.Array(PlanThreadId)),
  criticalPath: Schema.Array(PlanThreadId),
  maxParallelism: NonNegativeInt,
  initialFrontier: Schema.Array(PlanThreadId),
});
export type GraphAnalysis = typeof GraphAnalysis.Type;

export const ExecutionPlanGraph = Schema.Struct({
  document: PlanDocument,
  analysis: GraphAnalysis,
});
export type ExecutionPlanGraph = typeof ExecutionPlanGraph.Type;

export const CatalogModel = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  optionDescriptors: Schema.Array(ProviderOptionDescriptor),
  defaultOptions: Schema.optionalKey(Schema.Array(ProviderOptionSelection)),
  optionId: Schema.optionalKey(TrimmedNonEmptyString),
  efforts: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  reviewEfforts: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type CatalogModel = typeof CatalogModel.Type;

export const RoutingContext = Schema.Struct({
  catalog: Schema.Array(CatalogModel),
  defaults: ModelRolePins,
  unavailableRoles: Schema.optionalKey(
    Schema.Array(Schema.Struct({ role: ModelRoleId, effort: TrimmedNonEmptyString })),
  ),
  projectDefault: Schema.optionalKey(ModelSelection),
  policyRequired: Schema.optionalKey(Schema.Boolean),
  rolesRevision: NonNegativeInt,
  policySnapshot: Schema.NullOr(Schema.String),
});
export type RoutingContext = typeof RoutingContext.Type;

export const ReviewPolicy = Schema.Struct({
  freshContext: Schema.Literal(true),
  inputs: Schema.Tuple([
    Schema.Literal("acceptance"),
    Schema.Literal("ownedDiff"),
    Schema.Literal("testOutput"),
  ]),
  maxPasses: Schema.Literal(1),
  maxFixCycles: Schema.Literal(2),
});
export type ReviewPolicy = typeof ReviewPolicy.Type;

const executionLimits = {
  budget: BudgetConfig,
  reviewPolicy: ReviewPolicy,
  handoffMaxWords: Schema.Literal(250),
};

export const PlanningPromptConfig = Schema.Struct({
  roles: Schema.Array(ModelRoleId),
  ...executionLimits,
});
export type PlanningPromptConfig = typeof PlanningPromptConfig.Type;

export const CompiledThread = Schema.Struct({
  ...threadFields,
  run: ModelRoleAssignment,
  review: ModelRoleAssignment,
});
export type CompiledThread = typeof CompiledThread.Type;

const planIdentity = {
  environmentId: EnvironmentId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
};

export const CompiledExecutionPlan = Schema.Struct({
  version: Schema.Literal(1),
  ...planIdentity,
  ...executionLimits,
  threads: Schema.Array(CompiledThread),
  ...GraphAnalysis.fields,
  rolesRevision: RoutingContext.fields.rolesRevision,
  policySnapshot: RoutingContext.fields.policySnapshot,
}).check(
  Schema.makeFilter(
    ({ threads, edges, waves, criticalPath, initialFrontier }) => {
      const ids = new Set<PlanThreadId>();
      for (const { id } of threads) {
        if (ids.has(id)) return false;
        ids.add(id);
      }
      const known = (id: PlanThreadId) => ids.has(id);
      return (
        threads.every(({ dependsOn }) => dependsOn.every(known)) &&
        edges.every(({ from, to }) => known(from) && known(to)) &&
        waves.every((wave) => wave.every(known)) &&
        criticalPath.every(known) &&
        initialFrontier.every(known)
      );
    },
    { expected: "each thread reference to resolve to a unique compiled thread" },
  ),
);
export type CompiledExecutionPlan = typeof CompiledExecutionPlan.Type;

const preparedMetadata = {
  planId: PlanId,
  createdAt: IsoDateTime,
  sourceThreadId: Schema.optionalKey(ThreadId),
};

export const PreparedPlan = Schema.Struct({
  ...preparedMetadata,
  source: Schema.String,
  compiled: CompiledExecutionPlan,
});
export type PreparedPlan = typeof PreparedPlan.Type;

export const PreparedPlanSummary = Schema.Struct({
  ...preparedMetadata,
  ...planIdentity,
  threadCount: NonNegativeInt,
});
export type PreparedPlanSummary = typeof PreparedPlanSummary.Type;
