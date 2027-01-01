import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import {
  createMessageSearchTriggers,
  indexedMessageCondition,
  rebuildMessageSearch,
} from "../../orchestration-v2/messageSearchIndex.ts";
import {
  migrationSchemaProblem,
  migrationSchemaSql,
  type MigrationSchemaRow,
} from "../MigrationHistoryClassifier.ts";
import ComposerDrafts from "./138_ComposerDrafts.ts";
import ExecutionPlans from "./139_ExecutionPlans.ts";
import { createExecutionRuns } from "./140_ExecutionRuns.ts";

export const installOperatorIndexes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_operator_request_idx
    ON orchestration_v2_projection_turn_items(status, thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type = 'operator_request'
  `;
  // Only 098's original index may be replaced. The other 138 already has these expressions.
  yield* sql`DROP INDEX orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `;
});

const installMessageSearch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    )
  `;
  yield* createMessageSearchTriggers(sql);
  yield* rebuildMessageSearch(sql);
  yield* sql`
    INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
    VALUES ('integrity-check')
  `;
  const mismatch = yield* sql`
    SELECT count(*) FROM orchestration_v2_projection_messages AS messages
    LEFT JOIN orchestration_v2_message_search AS search ON search.rowid = messages.rowid
    WHERE ${indexedMessageCondition(sql)} AND json_extract(messages.payload_json, '$.text') IS NOT NULL
    HAVING count(*) <> count(search.rowid)
      OR count(*) <> (SELECT count(*) FROM orchestration_v2_message_search)
  `;
  if (mismatch.length > 0) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: "Message search rowids do not match indexable messages.",
    });
  }
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Effect's migrator records 142 first, inside this transaction. Recheck the incoming
  // objects against 138..141 under its write lock before replacing anything.
  const tail = yield* sql<{ id: number; name: string }>`
    SELECT migration_id AS id, name FROM effect_sql_migrations WHERE migration_id BETWEEN 138 AND 141
  `;
  const incoming = {
    latestId: 141,
    operator: tail.some(({ id, name }) => id === 138 && name === "OperatorRequestAndShellIndex"),
    hasPlans: tail.some(({ id }) => id === 139),
    hasRuns: tail.some(({ id }) => id === 140),
  };
  const schema = yield* sql.unsafe<MigrationSchemaRow>(migrationSchemaSql);
  const problem = migrationSchemaProblem(schema, incoming);
  if (problem) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: problem.message,
      cause: problem,
    });
  }
  if (incoming.operator) yield* ComposerDrafts;
  else yield* installOperatorIndexes;
  if (!incoming.hasPlans) yield* ExecutionPlans;
  if (!incoming.hasRuns) yield* createExecutionRuns;
  if (!schema.some(({ name }) => name === "orchestration_v2_message_search")) {
    yield* installMessageSearch;
  }

  yield* sql`
    CREATE INDEX idx_execution_runs_prepared_plan ON execution_runs(project_id, prepared_plan_id)
  `;
  yield* sql`
    CREATE TABLE execution_run_inputs (
      run_id TEXT PRIMARY KEY REFERENCES execution_runs(run_id) ON DELETE CASCADE,
      compiled_json TEXT NOT NULL,
      root_sha TEXT NOT NULL,
      workspace_root TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TRIGGER execution_run_inputs_immutable BEFORE UPDATE ON execution_run_inputs
    BEGIN SELECT RAISE(ABORT, 'Execution run inputs are immutable'); END
  `;
  // SQLite allows NULL text primary keys and REPLACE bypasses UPDATE triggers.
  yield* sql`
    CREATE TRIGGER execution_run_inputs_insert_once BEFORE INSERT ON execution_run_inputs
    WHEN new.run_id IS NULL OR EXISTS (SELECT 1 FROM execution_run_inputs WHERE run_id = new.run_id)
    BEGIN SELECT RAISE(ABORT, 'Expected a new execution run input'); END
  `;
  yield* sql`
    CREATE TABLE execution_run_revisions (
      run_id TEXT NOT NULL REFERENCES execution_runs(run_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      delta_json TEXT NOT NULL,
      PRIMARY KEY(run_id, revision)
    )
  `;
  yield* sql`
    CREATE TABLE canicode_invocations (
      invocation_id TEXT PRIMARY KEY NOT NULL,
      version INTEGER NOT NULL,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('thread', 'run_node')),
      scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      requested_target_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (environment_id, project_id, scope_kind, scope_id, request_id)
    )
  `;
  yield* sql`
    CREATE INDEX idx_canicode_invocation_parent
    ON canicode_invocations(scope_id, created_at, invocation_id) WHERE scope_kind = 'thread'
  `;
  yield* sql`
    CREATE INDEX idx_canicode_invocation_project ON canicode_invocations(project_id)
  `;
  yield* sql`
    CREATE TABLE canicode_execution_evidence (
      invocation_id TEXT NOT NULL REFERENCES canicode_invocations(invocation_id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL CHECK (attempt >= 1),
      version INTEGER NOT NULL,
      run_id TEXT,
      plan_thread_id TEXT,
      child_thread_id TEXT,
      binding_json TEXT,
      bound_target_json TEXT,
      observed_target_json TEXT,
      packet_sha256 TEXT,
      state TEXT NOT NULL,
      outcome TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (invocation_id, attempt),
      FOREIGN KEY (run_id, plan_thread_id) REFERENCES execution_run_nodes(run_id, plan_thread_id),
      CHECK ((run_id IS NULL) = (plan_thread_id IS NULL)),
      CHECK ((outcome IS NULL) = (completed_at IS NULL))
    )
  `;
  yield* sql`
    CREATE INDEX idx_canicode_evidence_run
    ON canicode_execution_evidence(run_id, plan_thread_id)
  `;
  yield* sql`
    CREATE INDEX idx_canicode_evidence_child ON canicode_execution_evidence(child_thread_id)
    WHERE child_thread_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX idx_canicode_evidence_pending
    ON canicode_execution_evidence(state, updated_at) WHERE outcome IS NULL
  `;

  const after = migrationSchemaProblem(yield* sql.unsafe<MigrationSchemaRow>(migrationSchemaSql), {
    ...incoming,
    latestId: 142,
  });
  if (after) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: after.message,
      cause: after,
    });
  }
});
