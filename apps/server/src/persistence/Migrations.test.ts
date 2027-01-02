import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Runtime from "effect/Runtime";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import * as ServerActivity from "../background/ServerActivity.ts";

import {
  classifyMigrationHistory,
  migrationSchemaFingerprint,
  migrationSchemaSql,
  type MigrationSchemaRow,
} from "./MigrationHistoryClassifier.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import WebPushSubscriptions from "./Migrations/131_WebPushSubscriptions.ts";
import AndroidShare from "./Migrations/141_android_share_wait_queue.ts";
import { installOperatorIndexes } from "./Migrations/142_CanicodeCompatibility.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

const activeTurnItemIndexNames = [
  "orchestration_v2_projection_turn_items_active_ordinal_idx",
  "orchestration_v2_projection_turn_items_active_run_idx",
];

const schemaNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name = 'web_push_subscriptions' OR name LIKE 'orchestration_v2_projection_turn_items_active_%'
    ORDER BY name
  `;
  return rows.map((row) => row.name);
});

const expectedSchemaNames = [...activeTurnItemIndexNames, "web_push_subscriptions"];

const migrationsAfter = (id: number) => migrationManifest.filter(([entryId]) => entryId > id);

const schema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.unsafe<MigrationSchemaRow>(migrationSchemaSql);
});

const assertRejected = Effect.fn("assertRejected")(function* (
  kind: "rejected_unknown" | "rejected_missing_object" | "rejected_conflict",
) {
  const sql = yield* SqlClient.SqlClient;
  const before = yield* schema;
  const recorded = yield* history;
  const result = classifyMigrationHistory(
    recorded.map(([id, name]) => ({ id, name })),
    before,
    migrationManifest,
  );
  assert.strictEqual(result.kind, kind);
  const changes = sql`SELECT total_changes() AS writes, schema_version FROM pragma_schema_version`;
  const version = yield* changes;
  const failure = yield* Effect.flip(runMigrations());
  assert.strictEqual(Runtime.getErrorExitCode(failure), 78);
  assert.include(failure.message, kind);
  assert.deepStrictEqual(yield* changes, version);
  assert.deepStrictEqual(yield* history, recorded);
  assert.deepStrictEqual(yield* schema, before);
});

it.effect.each([false, true])(
  "upgrades a v133 Fleetix journal (ack column present: %s)",
  (patched) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      if (patched) {
        yield* sql`ALTER TABLE fleetix_claim_journal ADD COLUMN hub_acknowledged INTEGER NOT NULL DEFAULT 0`;
      }
      yield* sql`
      INSERT INTO fleetix_claim_journal (claim_id, parent_thread_id, host, holder, confirmed_stopped)
      VALUES ('lease', 'parent', 'nomad', 'holder', 1)
    `;
      if (patched) yield* sql`UPDATE fleetix_claim_journal SET hub_acknowledged = 1`;
      assert.deepStrictEqual(yield* runMigrations(), migrationsAfter(133));
      assert.deepStrictEqual(
        yield* sql`SELECT claim_id, confirmed_stopped, hub_acknowledged, release_attempted FROM fleetix_claim_journal`,
        [
          {
            claim_id: "lease",
            confirmed_stopped: 1,
            hub_acknowledged: Number(patched),
            release_attempted: 0,
          },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("restores the fence after v133 deleted the journal but not the task claim", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 133 });
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES ('task','parent','node','remote','app_owned','completed','2026-01-01',
        '{"remoteChild":{"fleetixClaim":{"id":"lease","host":"nomad","holder":"holder"}}}')
    `;
    yield* sql`
      INSERT INTO fleetix_claim_journal (claim_id, parent_thread_id, host, holder)
      VALUES ('lease', 'parent', 'nomad', 'holder')
    `;
    yield* sql`DELETE FROM fleetix_claim_journal WHERE claim_id = 'lease'`;
    yield* runMigrations();
    assert.deepStrictEqual(yield* sql`SELECT * FROM fleetix_claim_journal`, [
      {
        claim_id: "lease",
        parent_thread_id: "parent",
        host: "nomad",
        holder: "holder",
        confirmed_stopped: 0,
        hub_acknowledged: 1,
        release_attempted: 1,
      },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

describe("Web Push migration id collisions", () => {
  // Fork builds recorded Web Push at 73, then 74, 78, 80, 86, then 117, before upstream took each id.
  it.effect.each([73, 74, 78, 80, 86, 117, 127])(
    "heals a database that recorded %i as WebPushSubscriptions",
    (staleId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: staleId - 1 });
        yield* WebPushSubscriptions;
        yield* sql`
        INSERT INTO web_push_subscriptions (endpoint, session_id, p256dh, auth, created_at)
        VALUES ('https://push.example/a', 'session-1', 'p', 'a', '2026-10-01T00:00:00.000Z')
      `;
        yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${staleId}, 'WebPushSubscriptions')
      `;

        assert.deepStrictEqual(yield* runMigrations(), migrationsAfter(staleId - 1));
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(yield* schemaNames, expectedSchemaNames);
        assert.strictEqual((yield* sql`SELECT endpoint FROM web_push_subscriptions`).length, 1);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("migrates a fresh database", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* schemaNames, expectedSchemaNames);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("adds deleted-thread resources after the Web Push migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      yield* sql`
        INSERT INTO web_push_subscriptions (endpoint, session_id, p256dh, auth, created_at)
        VALUES ('https://push.example/a', 'session-1', 'p', 'a', '2026-10-01T00:00:00.000Z')
      `;

      assert.deepStrictEqual(yield* runMigrations(), migrationsAfter(131));
      assert.deepStrictEqual(yield* sql`SELECT task_id FROM core_task`, []);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.strictEqual((yield* sql`SELECT endpoint FROM web_push_subscriptions`).length, 1);
      assert.deepStrictEqual(yield* sql`SELECT thread_id FROM deleted_thread_worktrees`, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades an upstream-only database", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 73 });
      assert.deepStrictEqual(yield* schemaNames, activeTurnItemIndexNames);
      assert.deepStrictEqual(yield* runMigrations(), migrationsAfter(73));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* schemaNames, expectedSchemaNames);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves an unrelated migration occupying 127 untouched", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (127, 'UnrelatedMigration')
      `;
      const before = yield* history;
      const exit = yield* Effect.exit(runMigrations());
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "recorded: UnrelatedMigration");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to reconcile a stale id when later migrations are recorded", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (73, 'WebPushSubscriptions'), (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "Cannot reconcile Web Push migration 73");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      const bounded = yield* Effect.flip(runMigrations({ toMigrationInclusive: 54 }));
      assert.strictEqual(Runtime.getErrorExitCode(bounded), 78);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps,
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a future id without modifying a current database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      yield* assertRejected("rejected_unknown");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

const assertConverged = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fresh = yield* runMigrations().pipe(
    Effect.andThen(schema),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  const actual = yield* schema;
  assert.strictEqual(migrationSchemaFingerprint(actual), migrationSchemaFingerprint(fresh));
  assert.isFalse(actual.some(({ name }) => name === "idx_execution_run_events_revision"));
  const shell = actual.find(({ name }) => name.endsWith("threads_active_shell_idx"));
  for (const key of ["environmentId", "threadId", "title"]) {
    assert.include(shell?.sql ?? "", `$.delegatedFrom.${key}`);
  }
  yield* sql`PRAGMA query_only = ON`;
  assert.deepStrictEqual(yield* runMigrations(), []);
});

const seedOperator = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 137 });
  yield* installOperatorIndexes;
  yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (138, 'OperatorRequestAndShellIndex')`;
});

describe("Canicode compatibility", () => {
  it.effect("upgrades and reopens a socket-activated database without dropping idle indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedOperator;
      const activity = yield* ServerActivity.make;
      yield* Effect.scoped(
        Layer.build(ServerActivity.layerDurableWork).pipe(
          Effect.provideService(ServerActivity.ServerActivity, activity),
        ),
      );
      const indexes = sql`SELECT name, sql FROM sqlite_schema WHERE name IN (
        'scheduled_tasks_busy_idx', 'orchestration_v2_projection_threads_pending_handoff_idx',
        'orchestration_v2_projection_provider_threads_invalid_json_idx'
      ) ORDER BY name`;
      const before = yield* indexes;
      assert.lengthOf(before, 3);
      assert.deepStrictEqual(yield* runMigrations(), migrationsAfter(138));
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* indexes, before);
      yield* sql`DROP INDEX scheduled_tasks_busy_idx`;
      yield* sql`CREATE INDEX scheduled_tasks_busy_idx ON scheduled_tasks(task_id) WHERE enabled = 1`;
      yield* assertRejected("rejected_conflict");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(
    ["ComposerDrafts", "OperatorRequestAndShellIndex"].flatMap((branch) =>
      [138, 139, 140, 141].map((id) => ({ branch, id })),
    ),
  )("resumes $branch after $id without rewriting its prefix", ({ branch, id }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (branch === "OperatorRequestAndShellIndex") yield* seedOperator;
      else yield* runMigrations({ toMigrationInclusive: 138 });
      yield* runMigrations({ toMigrationInclusive: id });
      const prefix = sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= ${id} ORDER BY migration_id`;
      const before = yield* prefix;
      assert.deepStrictEqual(yield* runMigrations(), migrationsAfter(id));
      assert.deepStrictEqual(yield* prefix, before);
      assert.deepStrictEqual((yield* history)[137], [138, branch]);
      yield* assertConverged;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([138, 139])("converges the real %i -> 141 gap without ledger backfill", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: id });
      yield* AndroidShare;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (141, 'android_share_wait_queue')`;
      yield* sql`INSERT INTO android_share_revoked_approvals VALUES ('device', 'approval', 10)`;
      const before = yield* history;
      assert.deepStrictEqual(yield* runMigrations(), [[142, "CanicodeCompatibility"]]);
      assert.deepStrictEqual(yield* history, [...before, [142, "CanicodeCompatibility"]]);
      assert.deepStrictEqual(yield* sql`SELECT approval_id FROM android_share_revoked_approvals`, [
        { approval_id: "approval" },
      ]);
      yield* assertConverged;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "rebuilds only the absent FTS variant with readable text, exact rowids and live triggers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 141 });
        for (const suffix of ["insert", "update", "delete", "thread_exclude", "thread_include"]) {
          yield* sql`DROP TRIGGER ${sql(`orchestration_v2_message_search_${suffix}`)}`;
        }
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (rowid, message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
        VALUES
          (5, 'a', 't', 'user', 0, 'now', 'now', '{"text":"encoded"}', 'readable needle'),
          (7, 'b', 't', 'assistant', 1, 'now', 'now', '{"text":"needle"}', NULL),
          (9, 'c', 't', 'assistant', 0, 'now', 'now', '{"text":"needle"}', NULL)
      `;
        yield* runMigrations();
        const matches = sql`SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'needle' ORDER BY rowid`;
        assert.deepStrictEqual(yield* matches, [{ rowid: 5 }, { rowid: 9 }]);
        yield* sql`UPDATE orchestration_v2_projection_messages SET streaming = 0 WHERE message_id = 'b'`;
        yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'c'`;
        assert.deepStrictEqual(yield* matches, [{ rowid: 5 }, { rowid: 7 }]);
        yield* assertConverged;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    [55, "DROP TABLE orchestration_v2_legacy_imports"],
    [73, "DROP TRIGGER orchestration_v2_message_search_delete"],
    [136, "DROP TABLE policy_iteration"],
    [137, "DROP TABLE autopilot_shift"],
    [138, "DROP INDEX idx_composer_drafts_deleted_at"],
    [139, "DROP TABLE execution_plan_role_defaults"],
    [140, "DROP INDEX idx_execution_run_events_replay"],
    [141, "DROP TABLE android_share_revoked_approvals"],
    [141, "DROP TRIGGER orchestration_v2_message_search_update"],
    [141, "DROP TABLE orchestration_v2_message_search"],
    [142, "DROP TABLE execution_run_revisions"],
    [142, "DROP INDEX idx_canicode_evidence_pending"],
  ] as const)("rejects an incomplete history before writes: %s", ([id, damage]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: id });
      yield* sql.unsafe(damage);
      yield* assertRejected("rejected_missing_object");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a hole at 139 followed by a recorded 140", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 141 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 139`;
      yield* assertRejected("rejected_unknown");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a same-name trigger that no longer maintains postings", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 138 });
      yield* sql`DROP TRIGGER orchestration_v2_message_search_delete`;
      yield* sql`CREATE TRIGGER orchestration_v2_message_search_delete AFTER DELETE ON orchestration_v2_projection_messages BEGIN SELECT 1; END`;
      yield* assertRejected("rejected_conflict");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a wrong shell predicate instead of replacing an unknown index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedOperator;
      yield* sql`DROP INDEX orchestration_v2_projection_threads_active_shell_idx`;
      yield* sql`CREATE INDEX orchestration_v2_projection_threads_active_shell_idx ON orchestration_v2_projection_threads(thread_id)`;
      yield* assertRejected("rejected_conflict");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects drift in a 142 constraint even with all tables and indexes present", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP TABLE execution_run_revisions`;
      yield* sql`CREATE TABLE execution_run_revisions (run_id TEXT NOT NULL, revision INTEGER NOT NULL, delta_json TEXT NOT NULL, PRIMARY KEY(run_id, revision))`;
      yield* assertRejected("rejected_conflict");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

const seedRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* runMigrations();
  yield* sql`
    INSERT INTO execution_runs (
      project_id, run_id, request_id, request_hash, environment_id, prepared_plan_id,
      base_branch_ref, max_concurrency, status, revision, created_at, updated_at
    ) VALUES
      ('p', 'run', 'one', 'h', 'e', 'plan', 'main', 1, 'running', 1, 'now', 'now'),
      ('p', 'run:a', 'two', 'h', 'e', 'plan', 'main', 1, 'running', 1, 'now', 'now')
  `;
  yield* sql`
    INSERT INTO execution_run_nodes VALUES ('run', 'a:b', '{}'), ('run', 'b', '{}'), ('run:a', 'b', '{}')
  `;
});

it.effect(
  "keeps inputs immutable and revisions unique per run, cascading both independently of audit events",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedRuns;
      const input = (id: string | null) =>
        sql`INSERT INTO execution_run_inputs VALUES (${id}, '{}', 'sha', '/work')`;
      const revision = (id: string, version: number) =>
        sql`INSERT INTO execution_run_revisions VALUES (${id}, ${version}, '{}')`;
      yield* Effect.flip(input(null));
      yield* Effect.flip(input("unknown"));
      yield* Effect.flip(revision("unknown", 1));
      yield* input("run");
      yield* input("run:a");
      yield* Effect.flip(input("run"));
      yield* Effect.flip(
        sql`UPDATE execution_run_inputs SET root_sha = 'new' WHERE run_id = 'run'`,
      );
      yield* Effect.flip(
        sql`INSERT OR REPLACE INTO execution_run_inputs VALUES ('run', '{}', 'new', '/work')`,
      );
      yield* revision("run", 1);
      yield* revision("run", 2);
      yield* revision("run:a", 1);
      yield* Effect.flip(revision("run", 1));
      yield* sql`
      INSERT INTO execution_run_events (run_id, type, payload_json, created_at) VALUES
        ('run:a', 'revision.v1', '{"run":{"revision":1}}', 'now'),
        ('run:a', 'revision.v1', '{"run":{"revision":1}}', 'now')
    `;
      yield* sql`DELETE FROM execution_runs WHERE run_id = 'run'`;
      assert.deepStrictEqual(yield* sql`SELECT run_id, root_sha FROM execution_run_inputs`, [
        { run_id: "run:a", root_sha: "sha" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT run_id, revision FROM execution_run_revisions`, [
        { run_id: "run:a", revision: 1 },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT count(*) AS n FROM execution_run_events`, [
        { n: 2 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "scopes invocation retries by owner and tuple, and binds attempts to a complete node key",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedRuns;
      const invoke = (
        id: string,
        kind: string | null,
        scope: string | null,
        env = "e",
        project = "p",
      ) => sql`
      INSERT INTO canicode_invocations (
        invocation_id, version, environment_id, project_id, scope_kind, scope_id,
        request_id, request_hash, requested_target_json, created_at
      ) VALUES (${id}, 1, ${env}, ${project}, ${kind}, ${scope}, 'request', 'h', '{}', 'now')
    `;
      const first = JSON.stringify(["run", "a:b"]);
      yield* invoke("chat", "thread", first);
      yield* invoke("node", "run_node", first);
      yield* invoke("other-node", "run_node", JSON.stringify(["run", "b"]));
      yield* invoke("other-run", "run_node", JSON.stringify(["run:a", "b"]));
      yield* invoke("other-env", "run_node", first, "another");
      yield* invoke("other-project", "run_node", first, "e", "another");
      for (const kind of ["thread", "run_node"]) {
        const duplicate = yield* Effect.flip(invoke("retry", kind, first));
        assert.strictEqual(duplicate.reason._tag, "UniqueViolation");
        yield* Effect.flip(invoke("empty", kind, ""));
        yield* Effect.flip(invoke("null", kind, null));
      }
      yield* Effect.flip(invoke("unknown", "unknown", first));
      yield* Effect.flip(invoke("no-kind", null, first));
      const attempt = (id: string, n: number, run: string | null, node: string | null) => sql`
      INSERT INTO canicode_execution_evidence (
        invocation_id, attempt, version, run_id, plan_thread_id, state, created_at, updated_at
      ) VALUES (${id}, ${n}, 1, ${run}, ${node}, 'requested', 'now', 'now')
    `;
      yield* attempt("chat", 1, null, null);
      yield* attempt("node", 1, "run", "a:b");
      yield* attempt("node", 2, "run", "a:b");
      yield* Effect.flip(attempt("node", 1, "run", "a:b"));
      yield* Effect.flip(attempt("chat", 0, null, null));
      yield* Effect.flip(attempt("unknown", 1, null, null));
      yield* Effect.flip(attempt("node", 3, "run", null));
      yield* Effect.flip(attempt("node", 3, null, "a:b"));
      yield* Effect.flip(attempt("node", 3, "run:a", "a:b"));
      yield* Effect.flip(sql`UPDATE canicode_execution_evidence SET outcome = 'denied'`);
      yield* Effect.flip(sql`UPDATE canicode_execution_evidence SET completed_at = 'now'`);
      yield* sql`UPDATE canicode_execution_evidence SET outcome = 'denied', completed_at = 'now'`;
      yield* sql`DELETE FROM canicode_invocations WHERE invocation_id = 'node'`;
      assert.deepStrictEqual(
        yield* sql`SELECT invocation_id, outcome FROM canicode_execution_evidence`,
        [{ invocation_id: "chat", outcome: "denied" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
