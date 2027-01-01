import {
  type ExecutionPlansListInput,
  type ExecutionPlansListResult,
  type ExecutionPlansSetDefaultsInput,
  type ExecutionPlansSetDefaultsResult,
  ModelRolePins,
  type PlanId,
  PreparedPlan,
  type PreparedPlanSummary,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export class ExecutionPlanConflict extends Schema.TaggedError<
  ExecutionPlanConflict,
  { readonly brand: unique symbol }
>()("ExecutionPlanConflict", {
  reason: Schema.Literals(["rolesRevision", "requestHash", "deleted", "planId", "projectId"]),
}) {}

type PlanKey = { readonly projectId: ProjectId; readonly planId: PlanId };
type SnapshotRow = Pick<PreparedPlan, "planId" | "createdAt" | "source"> & {
  readonly payload: string;
};

const rolesJson = Schema.fromJsonString(ModelRolePins);
// Keep optional source provenance with the compiled data so a tombstone erases both.
const payloadJson = Schema.fromJsonString(
  Schema.Struct({
    compiled: PreparedPlan.fields.compiled,
    sourceThreadId: PreparedPlan.fields.sourceThreadId,
  }),
);
const decodeSnapshot = Effect.fnUntraced(function* ({
  planId,
  createdAt,
  source,
  payload,
}: SnapshotRow) {
  return { planId, createdAt, source, ...(yield* Schema.decodeEffect(payloadJson)(payload)) };
});

function persistenceError(operation: string) {
  return (cause: unknown) =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(operation, cause)
      : new PersistenceSqlError({ operation, cause });
}

function writeError(operation: string) {
  const mapError = persistenceError(operation);
  const isConflict = Schema.is(ExecutionPlanConflict);
  return (cause: unknown) => (isConflict(cause) ? cause : mapError(cause));
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const getRoleDefaults = Effect.fn("ExecutionPlansRepository.getRoleDefaults")(
    function* (projectId: ProjectId) {
      const [row] = yield* sql<{ revision: number; roles: string }>`
        SELECT revision, roles_json AS roles FROM execution_plan_role_defaults
        WHERE project_id = ${projectId}
      `;
      return {
        rolesRevision: row?.revision ?? 0,
        defaults: row ? yield* Schema.decodeEffect(rolesJson)(row.roles) : [],
      } satisfies ExecutionPlansSetDefaultsResult;
    },
    Effect.mapError(persistenceError("getRoleDefaults")),
  );

  const setRoleDefaultsCas = Effect.fn("ExecutionPlansRepository.setRoleDefaultsCas")(
    function* (input: ExecutionPlansSetDefaultsInput & { readonly updatedAt: string }) {
      const { projectId, expectedRevision, defaults, updatedAt } = input;
      const roles = yield* Schema.encodeEffect(rolesJson)(defaults);
      const [row] = yield* expectedRevision === 0
        ? sql<{ revision: number }>`
            INSERT INTO execution_plan_role_defaults (project_id, revision, roles_json, updated_at)
            VALUES (${projectId}, 1, ${roles}, ${updatedAt})
            ON CONFLICT (project_id) DO NOTHING RETURNING revision
          `
        : sql<{ revision: number }>`
            UPDATE execution_plan_role_defaults
            SET revision = revision + 1, roles_json = ${roles}, updated_at = ${updatedAt}
            WHERE project_id = ${projectId} AND revision = ${expectedRevision}
            RETURNING revision
          `;
      if (!row) return yield* new ExecutionPlanConflict({ reason: "rolesRevision" });
      return { rolesRevision: row.revision, defaults } satisfies ExecutionPlansSetDefaultsResult;
    },
    Effect.mapError(writeError("setRoleDefaultsCas")),
  );

  const snapshot = sql`plan_id AS "planId", prepared_at AS "createdAt", source, compiled_json AS payload`;
  const getPrepared = Effect.fn("ExecutionPlansRepository.getPrepared")(
    function* ({ projectId, planId }: PlanKey) {
      const [row] = yield* sql<SnapshotRow>`
        SELECT ${snapshot} FROM prepared_execution_plans
        WHERE project_id = ${projectId} AND plan_id = ${planId} AND deleted_at IS NULL
      `;
      return row ? yield* decodeSnapshot(row) : null;
    },
    Effect.mapError(persistenceError("getPrepared")),
  );

  const insertPreparedIdempotent = Effect.fn("ExecutionPlansRepository.insertPreparedIdempotent")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly requestId: string;
      readonly requestHash: string;
      readonly expectedRolesRevision: number;
      readonly plan: PreparedPlan;
    }) {
      const { projectId, requestId, requestHash, expectedRolesRevision, plan } = input;
      const { compiled } = plan;
      const payload = yield* Schema.encodeEffect(payloadJson)(plan);
      // Write first: SQLite reserves the writer before checking defaults or resolving a retry.
      const inserted = yield* sql`
        INSERT INTO prepared_execution_plans (
          project_id, plan_id, request_id, request_hash, format_version, title, source,
          compiled_json, prepared_at
        )
        SELECT ${projectId}, ${plan.planId}, ${requestId}, ${requestHash}, ${compiled.version},
          ${compiled.title}, ${plan.source}, ${payload}, ${plan.createdAt}
        WHERE ${compiled.projectId} = ${projectId}
          AND ${compiled.rolesRevision} = ${expectedRolesRevision}
          AND COALESCE((SELECT revision FROM execution_plan_role_defaults
                        WHERE project_id = ${projectId}), 0) = ${expectedRolesRevision}
        ON CONFLICT DO NOTHING RETURNING plan_id
      `;
      if (inserted.length > 0) return plan;

      const [existing] = yield* sql<
        SnapshotRow & { requestHash: string; deletedAt: string | null }
      >`
        SELECT ${snapshot}, request_hash AS "requestHash", deleted_at AS "deletedAt"
        FROM prepared_execution_plans WHERE project_id = ${projectId} AND request_id = ${requestId}
      `;
      if (existing) {
        if (existing.deletedAt !== null) {
          return yield* new ExecutionPlanConflict({ reason: "deleted" });
        }
        if (existing.requestHash !== requestHash) {
          return yield* new ExecutionPlanConflict({ reason: "requestHash" });
        }
        return yield* decodeSnapshot(existing);
      }
      if (compiled.projectId !== projectId) {
        return yield* new ExecutionPlanConflict({ reason: "projectId" });
      }
      const collision = yield* sql`
        SELECT 1 FROM prepared_execution_plans
        WHERE project_id = ${projectId} AND plan_id = ${plan.planId}
      `;
      return yield* new ExecutionPlanConflict({
        reason: collision.length ? "planId" : "rolesRevision",
      });
    },
    sql.withTransaction,
    Effect.mapError(writeError("insertPreparedIdempotent")),
  );

  const listPrepared = Effect.fn("ExecutionPlansRepository.listPrepared")(
    function* ({ projectId, cursor, limit = 25 }: ExecutionPlansListInput) {
      const size = Math.min(25, Math.max(1, limit));
      // A deleted cursor still has its sort key, even though its payload is gone.
      const after =
        cursor === undefined
          ? sql``
          : sql`
              AND (prepared_at, plan_id) < (
                SELECT prepared_at, plan_id FROM prepared_execution_plans
                WHERE project_id = ${projectId} AND plan_id = ${cursor}
              )
            `;
      const rows = yield* sql<
        Omit<PreparedPlanSummary, "sourceThreadId"> & { sourceThreadId: ThreadId | null }
      >`
        SELECT plan_id AS "planId", prepared_at AS "createdAt", project_id AS "projectId", title,
          json_extract(compiled_json, '$.compiled.environmentId') AS "environmentId",
          json_extract(compiled_json, '$.sourceThreadId') AS "sourceThreadId",
          json_array_length(compiled_json, '$.compiled.threads') AS "threadCount"
        FROM prepared_execution_plans
        WHERE project_id = ${projectId} AND deleted_at IS NULL ${after}
        ORDER BY prepared_at DESC, plan_id DESC LIMIT ${size + 1}
      `;
      const plans: PreparedPlanSummary[] = [];
      for (const row of rows) {
        if (plans.length === size) break;
        const { sourceThreadId, ...summary } = row;
        plans.push(sourceThreadId === null ? summary : { ...summary, sourceThreadId });
      }
      return {
        plans,
        nextCursor: rows.length > size ? (plans.at(-1)?.planId ?? null) : null,
      } satisfies ExecutionPlansListResult;
    },
    Effect.mapError(persistenceError("listPrepared")),
  );

  const deletePrepared = Effect.fn("ExecutionPlansRepository.deletePrepared")(
    function* ({ projectId, planId, deletedAt }: PlanKey & { readonly deletedAt: string }) {
      const rows = yield* sql`
        UPDATE prepared_execution_plans
        SET title = '', source = '', compiled_json = '', deleted_at = ${deletedAt}
        WHERE project_id = ${projectId} AND plan_id = ${planId} AND deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM execution_runs
            WHERE project_id = ${projectId} AND prepared_plan_id = ${planId}
          )
        RETURNING plan_id
      `;
      return rows.length > 0;
    },
    Effect.mapError(persistenceError("deletePrepared")),
  );

  const purge = (predicate: Fragment) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM prepared_execution_plans WHERE ${predicate}`;
        yield* sql`DELETE FROM execution_plan_role_defaults WHERE ${predicate}`;
      }),
    );

  const purgeForDeletedProject = Effect.fn("ExecutionPlansRepository.purgeForDeletedProject")(
    (projectId: ProjectId) => purge(sql`project_id = ${projectId}`),
    Effect.mapError(persistenceError("purgeForDeletedProject")),
  );

  const sweepOrphanedProjects = Effect.fn("ExecutionPlansRepository.sweepOrphanedProjects")(
    (
      projects: ReadonlyArray<{ readonly projectId: ProjectId; readonly deletedAt: string | null }>,
    ) => {
      const active: ProjectId[] = [];
      for (const project of projects) {
        if (project.deletedAt === null) active.push(project.projectId);
      }
      return purge(sql`project_id NOT IN (SELECT value FROM json_each(${JSON.stringify(active)}))`);
    },
    Effect.mapError(persistenceError("sweepOrphanedProjects")),
  );

  return {
    getRoleDefaults,
    setRoleDefaultsCas,
    listPrepared,
    getPrepared,
    insertPreparedIdempotent,
    deletePrepared,
    purgeForDeletedProject,
    sweepOrphanedProjects,
  };
});

export class ExecutionPlansRepository extends Context.Service<
  ExecutionPlansRepository,
  Effect.Success<typeof make>
>()("t3/persistence/ExecutionPlans/ExecutionPlansRepository") {}

export const layer = Layer.effect(ExecutionPlansRepository, make);
