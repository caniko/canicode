import {
  ExecutionRun,
  type ExecutionRunId,
  ExecutionRunNodeState,
  type ExecutionRunsListInput,
  ExecutionRunSummary,
  IsoDateTime,
  type PlanThreadId,
  type ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export class ExecutionRunConflict extends Schema.TaggedError<
  ExecutionRunConflict,
  { readonly brand: unique symbol }
>()("ExecutionRunConflict", {
  reason: Schema.Literals(["requestHash", "runId", "revision", "planThreadId"]),
}) {}

type RunKey = { readonly projectId: ProjectId; readonly runId: ExecutionRunId };
type CreateRun = RunKey &
  Pick<
    ExecutionRun,
    "environmentId" | "preparedPlanId" | "baseBranchRef" | "maxConcurrency" | "createdAt"
  > & {
    readonly requestId: string;
    readonly requestHash: string;
    readonly planThreadIds: ReadonlyArray<PlanThreadId>;
  };

const encodeNode = Schema.encodeEffect(Schema.fromJsonString(ExecutionRunNodeState));
const runRow = Schema.Struct({
  ...ExecutionRun.fields,
  nodes: Schema.fromJsonString(ExecutionRun.fields.nodes),
});
const encodeRun = Schema.encodeEffect(runRow);
const decodeRun = Schema.decodeUnknownEffect(runRow);
const decodeSummary = Schema.decodeUnknownEffect(ExecutionRunSummary);
const statusChange = Schema.Struct({
  status: ExecutionRun.fields.status,
  updatedAt: IsoDateTime,
  completedAt: ExecutionRun.fields.completedAt,
});
const encodeStatusChange = Schema.encodeEffect(statusChange);
const event = Schema.Struct({
  type: TrimmedNonEmptyString,
  payload: Schema.fromJsonString(Schema.Json),
  createdAt: IsoDateTime,
});
const encodeEvent = Schema.encodeEffect(event);
const decodeEvents = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ seq: Schema.Int, runId: ExecutionRun.fields.id, ...event.fields })),
);
type AppendEvent = RunKey & typeof event.Type;

function pendingNode(planThreadId: PlanThreadId): ExecutionRunNodeState {
  return {
    planThreadId,
    status: "pending",
    attempt: 0,
    fixCyclesUsed: 0,
    runtimeThreadId: null,
    reviewerThreadId: null,
    worktreePath: null,
    baseRefSha: null,
    headCommitSha: null,
    peakTokensObserved: 0,
    handoffs: [],
    diffViolations: [],
    blockingReason: null,
    startedAt: null,
    completedAt: null,
  };
}

function persistenceError(operation: string) {
  return (cause: unknown) =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(operation, cause)
      : new PersistenceSqlError({ operation, cause });
}

function writeError(operation: string) {
  const mapError = persistenceError(operation);
  const isConflict = Schema.is(ExecutionRunConflict);
  return (cause: unknown) => (isConflict(cause) ? cause : mapError(cause));
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const metadata = sql`
    run_id AS id, project_id AS "projectId", environment_id AS "environmentId",
    prepared_plan_id AS "preparedPlanId", base_branch_ref AS "baseBranchRef",
    max_concurrency AS "maxConcurrency", status, revision, created_at AS "createdAt",
    updated_at AS "updatedAt", completed_at AS "completedAt"
  `;
  const snapshot = sql`
    ${metadata}, (
      SELECT json_group_object(plan_thread_id, json(state_json)) FROM execution_run_nodes
      WHERE run_id = execution_runs.run_id
    ) AS nodes
  `;

  const getRun = Effect.fn("ExecutionRunsRepository.getRun")(
    function* ({ projectId, runId }: RunKey) {
      const [row] = yield* sql`
        SELECT ${snapshot} FROM execution_runs WHERE project_id = ${projectId} AND run_id = ${runId}
      `;
      return row ? yield* decodeRun(row) : null;
    },
    Effect.mapError(persistenceError("getRun")),
  );

  const createRunIdempotent = Effect.fn("ExecutionRunsRepository.createRunIdempotent")(
    function* (input: CreateRun) {
      const { projectId, runId, requestId, requestHash, createdAt, planThreadIds } = input;
      // Take the SQLite writer before resolving retries so the whole run is one snapshot.
      const [inserted] = yield* sql<Omit<ExecutionRun, "nodes">>`
        INSERT INTO execution_runs (
          project_id, run_id, request_id, request_hash, environment_id, prepared_plan_id,
          base_branch_ref, max_concurrency, status, revision, created_at, updated_at
        ) VALUES (
          ${projectId}, ${runId}, ${requestId}, ${requestHash}, ${input.environmentId},
          ${input.preparedPlanId}, ${input.baseBranchRef}, ${input.maxConcurrency},
          'running', 0, ${createdAt}, ${createdAt}
        ) ON CONFLICT DO NOTHING RETURNING ${metadata}
      `;
      if (!inserted) {
        const [existing] = yield* sql<{ requestHash: string }>`
          SELECT ${snapshot}, request_hash AS "requestHash" FROM execution_runs
          WHERE project_id = ${projectId} AND request_id = ${requestId}
        `;
        if (!existing) return yield* new ExecutionRunConflict({ reason: "runId" });
        if (existing.requestHash !== requestHash) {
          return yield* new ExecutionRunConflict({ reason: "requestHash" });
        }
        return yield* decodeRun(existing);
      }

      const nodes: Record<PlanThreadId, ExecutionRunNodeState> = {};
      for (const id of planThreadIds) {
        if (Object.hasOwn(nodes, id)) {
          return yield* new ExecutionRunConflict({ reason: "planThreadId" });
        }
        nodes[id] = pendingNode(id);
      }
      const run: ExecutionRun = { ...inserted, nodes };
      const encoded = yield* encodeRun(run);
      yield* sql`
        INSERT INTO execution_run_nodes (run_id, plan_thread_id, state_json)
        SELECT ${runId}, key, value FROM json_each(${encoded.nodes})
      `;
      return run;
    },
    sql.withTransaction,
    Effect.mapError(writeError("createRunIdempotent")),
  );

  const listRuns = Effect.fn("ExecutionRunsRepository.listRuns")(
    function* ({ projectId, cursor, limit = 25 }: ExecutionRunsListInput) {
      const size = Math.min(25, Math.max(1, Math.trunc(limit)));
      const after =
        cursor === undefined
          ? sql``
          : sql`
              AND (created_at, run_id) < (
                SELECT created_at, run_id FROM execution_runs
                WHERE project_id = ${projectId} AND run_id = ${cursor}
              )
            `;
      const rows = yield* sql`
        SELECT ${metadata}, (
          SELECT count(*) FROM execution_run_nodes WHERE run_id = execution_runs.run_id
        ) AS "nodeCount"
        FROM execution_runs WHERE project_id = ${projectId} ${after}
        ORDER BY created_at DESC, run_id DESC LIMIT ${size + 1}
      `;
      const runs: ExecutionRunSummary[] = [];
      for (const row of rows) {
        if (runs.length === size) break;
        runs.push(yield* decodeSummary(row));
      }
      return { runs, nextCursor: rows.length > size ? (runs.at(-1)?.id ?? null) : null };
    },
    Effect.mapError(persistenceError("listRuns")),
  );

  const updateRunStatusCas = Effect.fn("ExecutionRunsRepository.updateRunStatusCas")(
    function* (
      input: RunKey &
        typeof statusChange.Type & {
          readonly expectedRevision: number;
        },
    ) {
      const { projectId, runId, expectedRevision } = input;
      const { status, updatedAt, completedAt } = yield* encodeStatusChange(input);
      const [row] = yield* sql<{ revision: number }>`
        UPDATE execution_runs SET status = ${status}, updated_at = ${updatedAt},
          completed_at = ${completedAt}, revision = revision + 1
        WHERE project_id = ${projectId} AND run_id = ${runId} AND revision = ${expectedRevision}
        RETURNING revision
      `;
      if (!row) return yield* new ExecutionRunConflict({ reason: "revision" });
      return row;
    },
    Effect.mapError(writeError("updateRunStatusCas")),
  );

  const insertEvent = Effect.fnUntraced(function* (input: AppendEvent) {
    const { projectId, runId } = input;
    const { type, payload, createdAt } = yield* encodeEvent(input);
    const [row] = yield* sql<{ seq: number }>`
      INSERT INTO execution_run_events (run_id, type, payload_json, created_at)
      SELECT run_id, ${type}, ${payload}, ${createdAt} FROM execution_runs
      WHERE project_id = ${projectId} AND run_id = ${runId} RETURNING seq
    `;
    if (!row) return yield* new ExecutionRunConflict({ reason: "runId" });
    return row;
  });

  const appendEvent = Effect.fn("ExecutionRunsRepository.appendEvent")(
    insertEvent,
    Effect.mapError(writeError("appendEvent")),
  );

  const updateNodeState = Effect.fn("ExecutionRunsRepository.updateNodeState")(
    function* ({
      projectId,
      runId,
      node,
      updatedAt,
    }: RunKey & {
      readonly node: ExecutionRunNodeState;
      readonly updatedAt: string;
    }) {
      const state = yield* encodeNode(node);
      const [run] = yield* sql<{ revision: number }>`
        UPDATE execution_runs SET revision = revision + 1, updated_at = ${updatedAt}
        WHERE project_id = ${projectId} AND run_id = ${runId} RETURNING revision
      `;
      if (!run) return yield* new ExecutionRunConflict({ reason: "runId" });
      const [changed] = yield* sql`
        UPDATE execution_run_nodes SET state_json = ${state}
        WHERE run_id = ${runId} AND plan_thread_id = ${node.planThreadId} RETURNING plan_thread_id
      `;
      if (!changed) return yield* new ExecutionRunConflict({ reason: "planThreadId" });
      const { seq } = yield* insertEvent({
        projectId,
        runId,
        type: "node.updated",
        payload: { planThreadId: node.planThreadId, status: node.status, attempt: node.attempt },
        createdAt: updatedAt,
      });
      return { revision: run.revision, seq };
    },
    sql.withTransaction,
    Effect.mapError(writeError("updateNodeState")),
  );

  const listEventsSince = Effect.fn("ExecutionRunsRepository.listEventsSince")(
    function* ({ projectId, runId, since = 0 }: RunKey & { readonly since?: number }) {
      const rows = yield* sql`
        SELECT seq, run_id AS "runId", type, payload_json AS payload, created_at AS "createdAt"
        FROM execution_run_events WHERE run_id = ${runId} AND seq > ${since}
          AND EXISTS (SELECT 1 FROM execution_runs WHERE project_id = ${projectId} AND run_id = ${runId})
        ORDER BY seq
      `;
      return yield* decodeEvents(rows);
    },
    Effect.mapError(persistenceError("listEventsSince")),
  );

  const purgeForDeletedProject = Effect.fn("ExecutionRunsRepository.purgeForDeletedProject")(
    function* (projectId: ProjectId) {
      const ids = sql`SELECT run_id FROM execution_runs WHERE project_id = ${projectId}`;
      yield* sql`DELETE FROM execution_run_events WHERE run_id IN (${ids})`;
      yield* sql`DELETE FROM execution_run_nodes WHERE run_id IN (${ids})`;
      yield* sql`DELETE FROM execution_runs WHERE project_id = ${projectId}`;
    },
    sql.withTransaction,
    Effect.mapError(persistenceError("purgeForDeletedProject")),
  );

  return {
    createRunIdempotent,
    getRun,
    listRuns,
    updateRunStatusCas,
    updateNodeState,
    appendEvent,
    listEventsSince,
    purgeForDeletedProject,
  };
});

export class ExecutionRunsRepository extends Context.Service<
  ExecutionRunsRepository,
  Effect.Success<typeof make>
>()("t3/persistence/ExecutionRuns/ExecutionRunsRepository") {}

export const layer = Layer.effect(ExecutionRunsRepository, make);
