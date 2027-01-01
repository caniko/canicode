// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous digest and identifier for a bounded, server-owned snapshot.
import * as NodeCrypto from "node:crypto";
import {
  BindingCheckResult,
  BUILTIN_MODEL_ROLES,
  DEFAULT_BUDGET,
  ExecutionPlanGraph,
  type ExecutionPlansCheckInput,
  type ExecutionPlansCheckResult,
  type ExecutionPlansContextInput,
  type ExecutionPlansContextResult,
  type ExecutionPlansDeleteInput,
  type ExecutionPlansGetInput,
  type ExecutionPlansListInput,
  ExecutionPlansPrepareInput,
  type ExecutionPlansPrepareResult,
  type ExecutionPlansSetDefaultsInput,
  ExecutionPlanStaleResolutionError,
  type ModelRoleAssignment,
  ModelSelection,
  PlanId,
  PlanThreadId,
  type Project,
  type ProjectId,
  type RoutingContext,
} from "@t3tools/contracts";
import {
  compileExecutionPlan,
  parsePlanDocument,
  PLAN_LIMITS,
  resolveRoutes,
} from "@t3tools/shared/executionPlan";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ExecutionPlanConflict, ExecutionPlansRepository } from "../persistence/ExecutionPlans.ts";
import * as Projects from "../project/ProjectService.ts";
import { ExecutionPlanRouting } from "./Routing.ts";

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(ExecutionPlansPrepareInput));
const sameBinding = Schema.toEquivalence(BindingCheckResult);
const sameSelection = Schema.toEquivalence(ModelSelection);
const isGraph = Schema.is(ExecutionPlanGraph);

function stale(
  reason: ExecutionPlanStaleResolutionError["reason"],
  { rolesRevision, policySnapshot }: Pick<RoutingContext, "rolesRevision" | "policySnapshot">,
) {
  return new ExecutionPlanStaleResolutionError({
    reason,
    detail: JSON.stringify({ rolesRevision, policySnapshot }),
  });
}

const make = Effect.gen(function* () {
  const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
  const projects = yield* Projects.ProjectService;
  const locks = yield* Projects.ProjectWriteLock;
  const plans = yield* ExecutionPlansRepository;
  const routing = yield* ExecutionPlanRouting;
  const sql = yield* SqlClient.SqlClient;

  const active = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new Projects.ProjectNotFoundError({ projectId });
    }
    return project.value;
  });

  // Project deletion takes this same lock. Keep provider and policy I/O outside the transaction.
  const write = <A, E>(
    projectId: ProjectId,
    operation: (project: Project) => Effect.Effect<A, E>,
  ) => locks.withLock(projectId, sql.withTransaction(Effect.flatMap(active(projectId), operation)));

  const context = Effect.fn("ExecutionPlansService.context")(function* ({
    projectId,
  }: ExecutionPlansContextInput) {
    yield* active(projectId);
    const live = yield* routing.buildRoutingContext(projectId);
    const roles = new Set(BUILTIN_MODEL_ROLES);
    for (const { role } of live.defaults) roles.add(role);
    return {
      environmentId,
      routing: live,
      planningPrompt: {
        roles: [...roles],
        budget: DEFAULT_BUDGET,
        reviewPolicy: {
          freshContext: true,
          inputs: ["acceptance", "ownedDiff", "testOutput"],
          maxPasses: 1,
          maxFixCycles: 2,
        },
        handoffMaxWords: 250,
      },
    } satisfies ExecutionPlansContextResult;
  });

  const list = Effect.fn("ExecutionPlansService.list")(function* (input: ExecutionPlansListInput) {
    yield* active(input.projectId);
    return yield* plans.listPrepared(input);
  });

  const get = Effect.fn("ExecutionPlansService.get")(function* (input: ExecutionPlansGetInput) {
    yield* active(input.projectId);
    return { plan: yield* plans.getPrepared(input) };
  });

  const remove = Effect.fn("ExecutionPlansService.delete")(function* (
    input: ExecutionPlansDeleteInput,
  ) {
    const deletedAt = yield* now;
    const deleted = yield* write(input.projectId, () =>
      plans.deletePrepared({ ...input, deletedAt }),
    );
    return { deleted };
  });

  const resolve = Effect.fnUntraced(function* ({ projectId, source }: ExecutionPlansCheckInput) {
    const live = yield* routing.buildRoutingContext(projectId);
    const parsed = parsePlanDocument(source, live);
    const proposed: BindingCheckResult[] = [];
    for (const [threadId, { run, review }] of parsed.routes) {
      proposed.push({ threadId, run, review });
    }
    const checked = yield* routing.checkBindings(projectId, proposed);
    const policySnapshot = proposed.length ? checked.policySnapshot : live.policySnapshot;
    const metadata = { rolesRevision: live.rolesRevision, policySnapshot };
    const policyChanged = policySnapshot !== live.policySnapshot;
    const diagnostics = checked.diagnostics.length
      ? [...parsed.diagnostics, ...checked.diagnostics]
      : parsed.diagnostics;
    return { parsed, diagnostics, bindings: checked.results, policyChanged, ...metadata };
  });

  const check = Effect.fn("ExecutionPlansService.check")(function* (
    input: ExecutionPlansCheckInput,
  ) {
    yield* active(input.projectId);
    const { parsed, policyChanged, ...result } = yield* resolve(input);
    if (policyChanged) {
      result.bindings = [];
      if (!result.diagnostics.some((issue) => issue.severity === "error")) {
        result.diagnostics = [
          ...result.diagnostics,
          {
            severity: "error",
            code: "policy",
            line: 1,
            column: 1,
            message: "Policy changed while the plan was being checked.",
            fix: "Check the plan again against the current policy.",
          },
        ];
      }
    }
    const graph = { document: parsed.document, analysis: parsed.analysis };
    return { ...result, graph: isGraph(graph) ? graph : null } satisfies ExecutionPlansCheckResult;
  });

  // The repository arbitrates concurrent inserts, but a completed retry must not depend on live routes.
  const replay = Effect.fnUntraced(function* (
    { projectId, requestId }: ExecutionPlansPrepareInput,
    requestHash: string,
  ) {
    const [row] = yield* sql<{ planId: PlanId; requestHash: string; deletedAt: string | null }>`
      SELECT plan_id AS "planId", request_hash AS "requestHash", deleted_at AS "deletedAt"
      FROM prepared_execution_plans WHERE project_id = ${projectId} AND request_id = ${requestId}
    `;
    if (!row) return null;
    if (row.deletedAt !== null) return yield* new ExecutionPlanConflict({ reason: "deleted" });
    if (row.requestHash !== requestHash) {
      return yield* new ExecutionPlanConflict({ reason: "requestHash" });
    }
    const plan = yield* plans.getPrepared({ projectId, planId: row.planId });
    if (!plan) return yield* new ExecutionPlanConflict({ reason: "deleted" });
    return plan;
  });

  const prepare = Effect.fn("ExecutionPlansService.prepare")(function* (
    input: ExecutionPlansPrepareInput,
  ) {
    const { projectId, source, sourceThreadId, requestId, expectedBindings } = input;
    yield* active(projectId);
    if (Buffer.byteLength(source, "utf8") > PLAN_LIMITS.maxBytes) {
      return {
        plan: null,
        diagnostics: [
          {
            severity: "error",
            code: "limit",
            line: 1,
            column: 1,
            message: "Plan source exceeds 512 KiB.",
            fix: "Shorten the plan to at most 512 KiB of UTF-8 text.",
          },
        ],
      } satisfies ExecutionPlansPrepareResult;
    }
    const requestHash = NodeCrypto.hash("sha256", yield* encodeRequest(input));
    const existing = yield* replay(input, requestHash);
    if (existing) return { plan: existing, diagnostics: [] };

    const live = yield* resolve(input);
    if (live.rolesRevision !== input.expectedRolesRevision)
      return yield* stale("rolesRevision", live);
    if (live.policyChanged || live.policySnapshot !== input.expectedPolicySnapshot)
      return yield* stale("policySnapshot", live);
    const expected = new Map(expectedBindings.map((binding) => [binding.threadId, binding]));
    if (expected.size !== live.bindings.length || expected.size !== expectedBindings.length) {
      return yield* stale("bindings", live);
    }
    for (const binding of live.bindings) {
      const confirmed = expected.get(binding.threadId);
      if (!confirmed || !sameBinding(confirmed, binding)) return yield* stale("bindings", live);
    }
    if (live.diagnostics.some((issue) => issue.severity === "error")) {
      return { plan: null, diagnostics: live.diagnostics };
    }
    if (live.bindings.length !== live.parsed.document.threads.length) {
      return yield* stale("bindings", live);
    }
    // Project defaults can change during policy I/O without advancing the role-pin revision.
    let workspaceDefault: ModelSelection | undefined;
    if (
      live.bindings.some(
        ({ run, review }) => run.source === "workspace" || review.source === "workspace",
      )
    ) {
      const current = yield* routing.buildRoutingContext(projectId);
      workspaceDefault = current.projectDefault;
      if (current.rolesRevision !== live.rolesRevision)
        return yield* stale("rolesRevision", current);
      if (current.policySnapshot !== live.policySnapshot)
        return yield* stale("policySnapshot", current);
      const { routes } = resolveRoutes(live.parsed.document, current);
      for (const binding of live.bindings) {
        const route = routes.get(binding.threadId);
        if (
          !route ||
          !sameBinding(binding, {
            threadId: binding.threadId,
            run: route.run,
            review: route.review,
          })
        ) {
          return yield* stale("bindings", current);
        }
      }
    }
    const compiled = compileExecutionPlan(live.parsed, {
      projectId,
      environmentId,
      rolesRevision: live.rolesRevision,
      policySnapshot: live.policySnapshot,
    });
    if (!compiled.ok) return { plan: null, diagnostics: compiled.diagnostics };
    const insert = plans.insertPreparedIdempotent({
      projectId,
      requestId,
      requestHash,
      expectedRolesRevision: live.rolesRevision,
      plan: {
        planId: PlanId.make(NodeCrypto.randomUUID()),
        createdAt: yield* now,
        source,
        ...(sourceThreadId === undefined ? {} : { sourceThreadId }),
        compiled: compiled.compiled,
      },
    });
    const plan = yield* write(projectId, (project) =>
      Effect.gen(function* () {
        // Re-read only the effective selection under the same lock as project settings updates.
        if (workspaceDefault) {
          const selection = yield* routing.getProjectDefault(project);
          if (!selection || !sameSelection(selection, workspaceDefault)) {
            return yield* stale("bindings", live);
          }
        }
        return yield* insert;
      }),
    ).pipe(
      Effect.catchIf(
        (error) => error._tag === "ExecutionPlanConflict" && error.reason === "rolesRevision",
        () =>
          Effect.flatMap(routing.buildRoutingContext(projectId), (updated) =>
            Effect.fail(stale("rolesRevision", updated)),
          ),
      ),
    );
    // Warnings belong to Preview; the snapshot stores no diagnostics to replay on a retry.
    return { plan, diagnostics: [] };
  });

  const validateDefaults = Effect.fnUntraced(function* ({
    projectId,
    defaults,
  }: ExecutionPlansSetDefaultsInput) {
    if (!defaults.length) return;
    const live = yield* routing.buildRoutingContext(projectId);
    const runs: ModelRoleAssignment[] = [];
    const reviews: ModelRoleAssignment[] = [];
    for (const {
      role,
      pin: [instanceId, model, effort],
    } of defaults) {
      const entry = live.catalog.find((m) => m.instanceId === instanceId && m.model === model);
      const review = role === "reviewer" || role.startsWith("reviewer_");
      if (
        !entry ||
        !(review ? entry.reviewEfforts : entry.efforts).includes(effort) ||
        (live.policyRequired && effort === "auto")
      ) {
        return yield* new Projects.ProjectInvalidError({
          projectId,
          detail: `${instanceId}/${model} at ${effort} is not available for ${role}.`,
        });
      }
      (review ? reviews : runs).push({
        role,
        source: "workspace",
        effort,
        freshContext: true,
        selection: { instanceId, model, options: [{ id: entry.optionId, value: effort }] },
      });
    }
    // Catalog run tiers are the union of leaf and coordinator permissions. Check the actual roles.
    const bindings: BindingCheckResult[] = [];
    for (let i = 0; i < Math.max(runs.length, reviews.length); i++) {
      bindings.push({
        threadId: PlanThreadId.make(`T${i}`),
        run: runs[i] ?? runs[0] ?? reviews[i]!,
        review: reviews[i] ?? reviews[0] ?? runs[i]!,
      });
    }
    const checked = yield* routing.checkBindings(projectId, bindings);
    // Routing checks pairs. For a one-sided update the mirrored side has no pin to validate.
    const invalid = checked.diagnostics.find(
      (issue) =>
        issue.severity === "error" &&
        (runs.length > 0 || issue.field !== "runModel") &&
        (reviews.length > 0 || issue.field !== "reviewModel"),
    );
    if (invalid)
      return yield* new Projects.ProjectInvalidError({ projectId, detail: invalid.message });
    if (live.policySnapshot !== checked.policySnapshot) {
      return yield* stale("policySnapshot", {
        rolesRevision: live.rolesRevision,
        policySnapshot: checked.policySnapshot,
      });
    }
  });

  const setDefaults = Effect.fn("ExecutionPlansService.setDefaults")(function* (
    input: ExecutionPlansSetDefaultsInput,
  ) {
    yield* active(input.projectId);
    yield* validateDefaults(input);
    const updatedAt = yield* now;
    return yield* write(input.projectId, () => plans.setRoleDefaultsCas({ ...input, updatedAt }));
  });

  return { context, list, get, check, prepare, delete: remove, setDefaults };
});

export class ExecutionPlansService extends Context.Service<
  ExecutionPlansService,
  Effect.Success<typeof make>
>()("t3/executionPlans/Service/ExecutionPlansService") {}

export const layer = Layer.effect(ExecutionPlansService, make).pipe(
  Layer.provide(Projects.layerWriteLock),
);
