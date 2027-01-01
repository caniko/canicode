// @effect-diagnostics nodeBuiltinImport:off -- The launcher checks compatibility synchronously, before constructing the writable SQLite layer.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { resolveChannelIdentity } from "@t3tools/shared/channelIdentity";
import { NPM_CLI_PACKAGE } from "@t3tools/shared/productIdentity";

import packageJson from "../../package.json" with { type: "json" };
import {
  classifyMigrationHistory,
  migrationSchemaSql,
  type MigrationSchemaRow,
} from "../persistence/MigrationHistoryClassifier.ts";
import { migrationManifest } from "../persistence/Migrations.ts";
import type * as ProcessRunner from "../processRunner.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  isSupportedLauncherProtocol,
  SERVICE_LAUNCHER_PROTOCOL,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

// A staged runtime's cold start can take over a minute on a loaded, swapping host.
const PREFLIGHT_TIMEOUT = Duration.minutes(3);
const decodePreflightJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type ServicePreflightResult =
  | {
      readonly status: "ready";
      readonly version: string;
      /** The launcher protocol the server named; it accepts no other in reply. */
      readonly launcherProtocol: SupportedLauncherProtocol;
    }
  | {
      readonly status: "blocked";
      readonly version: string;
      readonly reason: string;
      readonly exitCode?: 78;
    };

export function checkDatabaseHistory(databasePath: string) {
  try {
    // initializeV2Database copies V1 when V2 does not exist. Check the source before that copy.
    let path = databasePath;
    if (!NodeFS.statSync(path, { throwIfNoEntry: false })) {
      if (NodePath.basename(path) === "statev2.sqlite") {
        path = NodePath.join(NodePath.dirname(path), "state.sqlite");
      }
      if (!NodeFS.statSync(path, { throwIfNoEntry: false })) {
        return classifyMigrationHistory([], [], migrationManifest);
      }
    }

    // SQLite can create sidecars even on a read-only open. An immutable connection
    // avoids that on a checkpointed database, but would hide committed WAL frames.
    const wal = NodeFS.statSync(`${path}-wal`, { throwIfNoEntry: false });
    const walIndex = wal && NodeFS.statSync(`${path}-shm`, { throwIfNoEntry: false });
    if (wal?.size && !walIndex) {
      return {
        kind: "rejected_unknown",
        message: "Cannot verify the database without rebuilding its missing WAL index.",
        exitCode: 78,
      } as const;
    }
    const url = NodeURL.pathToFileURL(path);
    if (!walIndex && !NodeFS.statSync(`${path}-journal`, { throwIfNoEntry: false })) {
      url.searchParams.set("immutable", "1");
    }
    const db = new NodeSqlite.DatabaseSync(url.href, { readOnly: true });
    try {
      db.exec("BEGIN");
      const schema = db.prepare(migrationSchemaSql).all() as MigrationSchemaRow[];
      const recorded = schema.some(({ name }) => name === "effect_sql_migrations")
        ? (db
            .prepare(
              "SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id",
            )
            .all() as { id: number; name: string }[])
        : [];
      return classifyMigrationHistory(recorded, schema, migrationManifest);
    } finally {
      db.close();
    }
  } catch {
    return {
      kind: "rejected_unknown",
      message: "Could not read the database to confirm its migration history.",
      exitCode: 78,
    } as const;
  }
}

export function runServicePreflight(input: {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly version?: string;
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol } = input;
  if (!isSupportedLauncherProtocol(launcherProtocol)) {
    return {
      status: "blocked",
      version,
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but Canicode ${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install the exact CLI: \`npm install -g ${NPM_CLI_PACKAGE}@${version}\`.`,
        `Verify \`canicode --version\` and check for older launchers on PATH, then run \`canicode service install\` for the same Canicode home (default \`~/${resolveChannelIdentity(version).homeDirectory}\`, or set \`CANICODE_HOME\`).`,
        "Updating the desktop app does not update this CLI.",
      ].join(" "),
    };
  }

  const history = checkDatabaseHistory(input.databasePath);
  if (history.kind !== "accepted") {
    return {
      status: "blocked",
      version,
      exitCode: history.exitCode,
      reason: `This database has incompatible migration history: ${history.message} Start the build that wrote it, or report this history so an upgrade path can be added.`,
    };
  }

  return { status: "ready", version, launcherProtocol };
}

function decodeServicePreflightResult(
  value: unknown,
  launcherProtocol: SupportedLauncherProtocol,
): ServicePreflightResult | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.status === "ready" &&
    record.launcherProtocol === launcherProtocol &&
    typeof record.version === "string"
  ) {
    return { status: "ready", version: record.version, launcherProtocol };
  }
  if (
    record.status === "blocked" &&
    typeof record.version === "string" &&
    typeof record.reason === "string"
  ) {
    return { status: "blocked", version: record.version, reason: record.reason };
  }
  return undefined;
}

/** Asks a staged runtime whether it can run on this database under this launcher protocol. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly launcherProtocol: SupportedLauncherProtocol;
  }) {
    const step = "running the staged service preflight";
    const command = pinnedRuntimeCommand(input.runtime);
    const result = yield* input.runner
      .run({
        command: command.command,
        args: [
          ...command.args,
          "__service-preflight",
          "--database-path",
          input.databasePath,
          "--launcher-protocol",
          String(input.launcherProtocol),
        ],
        timeout: PREFLIGHT_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })));
    if (result.code !== 0 && result.code !== 78) {
      return yield* new PinnedRuntimeInstallError({
        step,
        exitCode: Number(result.code),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const parsed = yield* decodePreflightJson(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "decoding the staged service preflight", cause }),
      ),
    );
    const preflight = decodeServicePreflightResult(parsed, input.launcherProtocol);
    if (
      preflight === undefined ||
      preflight.version !== input.targetVersion ||
      (result.code !== 0 && preflight.status !== "blocked")
    ) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the staged service preflight",
      });
    }
    if (preflight.status === "blocked") {
      return yield* new PinnedRuntimePreflightBlockedError({
        version: input.targetVersion,
        reason: preflight.reason,
      });
    }
  },
);
