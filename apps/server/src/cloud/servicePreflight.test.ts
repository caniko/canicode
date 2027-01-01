import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";

import {
  BUILD_MIGRATION_HEAD,
  databaseMigrationHead,
} from "../persistence/databaseMigrationHead.ts";
import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import OrchestrationV2 from "../persistence/Migrations/055_OrchestrationV2.ts";
import RemoveRedundantProjectionIndexes from "../persistence/Migrations/056_RemoveRedundantProjectionIndexes.ts";

import { runServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain("npm install -g @canicode/cli@9.8.7");
  expect(reason).toContain("canicode service install");
  expect(reason).toContain("canicode --version");
  expect(reason).toContain("~/.canicode-v2");
  expect(reason).toContain("CANICODE_HOME");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

it.layer(NodeServices.layer)("service preflight database", (it) => {
  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      yield* runMigrations().pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: databasePath })),
      );
      using db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE)");
      const preflight = () =>
        runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      // The conflict is only in the WAL. Neither ignoring it nor creating a new index is safe.
      const orphan = path.join(path.dirname(databasePath), "orphan.sqlite");
      yield* fs.copyFile(databasePath, orphan);
      yield* fs.copyFile(`${databasePath}-wal`, `${orphan}-wal`);
      expect(
        runServicePreflight({ databasePath: orphan, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL }),
      ).toMatchObject({ status: "blocked", exitCode: 78 });
      expect(yield* fs.exists(`${orphan}-shm`)).toBe(false);
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 53 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            "54_OrchestrationV2": OrchestrationV2,
            "55_RemoveRedundantProjectionIndexes": RemoveRedundantProjectionIndexes,
          }),
        });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: preview })));
      expect(
        runServicePreflight({ databasePath: preview, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL })
          .status,
      ).toBe("ready");

      const newerId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
      db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(
        newerId,
        "FromNightly",
      );
      const result = preflight();
      expect(result).toMatchObject({ status: "blocked", exitCode: 78 });
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(
        runServicePreflight({
          databasePath: unreadable,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }).status,
      ).toBe("blocked");
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );

  it.effect(
    "rejects damaged bridge histories without changing the database or creating WAL files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bridge-preflight-" });
        const source = path.join(dir, "current.sqlite");
        yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const databasePath = path.join(dir, "statev2.sqlite");
        for (const damage of [
          "UPDATE effect_sql_migrations SET name = 'Unknown' WHERE migration_id = 140",
          "DROP TABLE execution_run_revisions",
          "DROP INDEX idx_execution_runs_prepared_plan; CREATE INDEX idx_execution_runs_prepared_plan ON execution_runs(run_id)",
          "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (9999, 'Newer')",
        ]) {
          yield* fs.copyFile(source, databasePath);
          const db = new NodeSqlite.DatabaseSync(databasePath);
          db.exec("PRAGMA journal_mode = WAL");
          db.exec(damage);
          db.close();
          const before = yield* fs.readFile(databasePath);
          const result = runServicePreflight({
            databasePath,
            launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          });
          expect(result).toMatchObject({ status: "blocked", exitCode: 78 });
          expect(Buffer.compare(yield* fs.readFile(databasePath), before)).toBe(0);
          expect((yield* fs.readDirectory(dir)).sort()).toEqual([
            "current.sqlite",
            "statev2.sqlite",
          ]);
        }
        yield* fs.rename(databasePath, path.join(dir, "state.sqlite"));
        expect(
          runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL }),
        ).toMatchObject({ status: "blocked", exitCode: 78 });
        expect(yield* fs.exists(databasePath)).toBe(false);
      }),
  );
});
