// @effect-diagnostics-next-line nodeBuiltinImport:off -- Preflight needs a synchronous, deterministic schema digest.
import * as NodeCrypto from "node:crypto";

import { reconciledV2PreviewHistory } from "./reconcileV2PreviewMigration.ts";
import { WEB_PUSH_MIGRATION_ID } from "./reconcileWebPushMigration.ts";

type MigrationRow = { readonly id: number; readonly name: string };
type Manifest = ReadonlyArray<readonly [number, string]>;
export type MigrationSchemaRow = {
  readonly name: string;
  readonly sql: string;
  readonly tableName: string;
};

// Implicit indexes are covered by the owning CREATE TABLE's primary/unique constraints.
export const migrationSchemaSql = `
  SELECT name, sql, tbl_name AS tableName FROM sqlite_schema
  WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
  ORDER BY name
`;

type Rejection = {
  readonly kind: "rejected_unknown" | "rejected_missing_object" | "rejected_conflict";
  readonly exitCode: 78;
  readonly message: string;
};

function reject(kind: Rejection["kind"], message: string): Rejection {
  return { kind, exitCode: 78, message };
}

const operatorMigration = "OperatorRequestAndShellIndex";
const staleWebPushIds = new Set([73, 74, 78, 80, 86, 117, 127]);

/** Project the two legacy reconcilers without touching the database. Gaps at 141 stay gaps. */
function classifyMigrationLedger(recorded: ReadonlyArray<MigrationRow>, manifest: Manifest) {
  const projected = reconciledV2PreviewHistory(recorded);
  if (projected === null) {
    return reject(
      "rejected_unknown",
      "Cannot upgrade V2 preview with unexpected later migrations.",
    );
  }
  if (
    projected !== recorded &&
    recorded.some(({ id, name }) => id === 54 && name === "OrchestrationV2") &&
    !recorded.some(({ id }) => id === 53)
  ) {
    return reject("rejected_unknown", "V2 preview 54 requires migration 53.");
  }
  const names = new Map<number, string>();
  let latestId = 0;
  let webPushId: number | undefined;
  for (const { id, name } of projected) {
    if (name === "WebPushSubscriptions" && id < WEB_PUSH_MIGRATION_ID && staleWebPushIds.has(id)) {
      if (projected.some((row) => row.id > id)) {
        return reject(
          "rejected_unknown",
          `Cannot reconcile Web Push migration ${id} with later migrations.`,
        );
      }
      webPushId = id;
      continue;
    }
    if (!Number.isSafeInteger(id) || id < 1 || id > manifest.length) {
      return reject("rejected_unknown", `Unknown migration ${id}_${name}.`);
    }
    if (names.has(id)) return reject("rejected_conflict", `Duplicate migration ${id}.`);
    names.set(id, name);
    latestId = Math.max(latestId, id);
  }
  if (webPushId !== undefined && webPushId !== latestId + 1) {
    return reject(
      "rejected_unknown",
      `Cannot reconcile Web Push migration ${webPushId} after a gap.`,
    );
  }
  const operator = names.get(138) === operatorMigration;
  for (const [id, name] of manifest) {
    if (id > latestId) break;
    const actual = names.get(id);
    if (actual === name || (id === 138 && operator)) continue;
    if (
      actual === undefined &&
      !operator &&
      names.has(141) &&
      (id === 140 || (id === 139 && !names.has(140)))
    )
      continue;
    return reject("rejected_unknown", `${id}_${name} (recorded: ${actual ?? "nothing"})`);
  }
  return {
    kind: "accepted" as const,
    latestId,
    preview: projected !== recorded,
    staleWebPush: webPushId !== undefined,
    operator,
    hasPlans: names.has(139),
    hasRuns: names.has(140),
  };
}

// Freeze sqlite_schema SQL, not just column names: partial predicates, JSON paths, checks,
// FK actions and trigger bodies are part of the bridge. Preserve literals byte for byte.
export function migrationSchemaFingerprint(rows: ReadonlyArray<MigrationSchemaRow>) {
  const normalized = rows.map(({ sql }) =>
    Array.from(sql.matchAll(/'(?:''|[^'])*'|[\w$]+|[^\s]/g), ([token]) =>
      token.startsWith("'") ? token : token.toLowerCase(),
    ).join(" "),
  );
  return NodeCrypto.hash("sha256", normalized.join("\n"));
}

const search = "orchestration_v2_message_search";
const shell = "orchestration_v2_projection_threads_active_shell_idx";
const operatorIndex = "orchestration_v2_projection_turn_items_operator_request_idx";

// Socket activation creates these partial indexes outside the migration ledger. Each can
// be absent after an interrupted startup. Only exclude its exact stored DDL from the base.
const runtimeIndexes: Record<string, string> = {
  scheduled_tasks_busy_idx: "781d224da24239813a2b69a3262b143fa4403deee4d0d6971c4bcad1996448ae",
  orchestration_v2_projection_threads_pending_handoff_idx:
    "26beddb4826558ff3d161a21d892d406279ce4f553ed530e89a2b14d309c0377",
  orchestration_v2_projection_provider_threads_invalid_json_idx:
    "2ad95ffba6bbdbc32838ee2de90b2e2133a3405c412d38bca8f822b283df86c0",
};

// Each digest is the corresponding fresh migration's objects in sqlite_schema.name order.
// The two operator indexes come from 1b8f8571's 138, not the composer branch.
const groups = {
  search: {
    names: [search, `${search}_config`, `${search}_data`, `${search}_docsize`, `${search}_idx`],
    digest: "e806c13b83f0d39fb32aab4f90335e4dcfa2e81380504dbad5c527997bc8ad80",
  },
  triggers: {
    names: ["delete", "insert", "thread_exclude", "thread_include", "update"].map(
      (s) => `${search}_${s}`,
    ),
    digest: "012ce1d9d79c5ec8c8d4c82df7ea8cdc7d13c1b70e419d810d73677b5a93d436",
  },
  originalShell: {
    names: [shell],
    digest: "e471cf66dc04f014ec59c4fd4803a36e66a062528efd518bc8107ceaf4295c78",
  },
  operator: {
    names: [shell, operatorIndex],
    digest: "5326cc7e8d40922cbdb18eeb7ecf75d60a7acbeab9747518ff3e9b85204606e1",
  },
  composer: {
    names: ["composer_drafts", "idx_composer_drafts_deleted_at", "idx_composer_drafts_env_thread"],
    digest: "55901cd7ec3ed4028bc0d70eab9ab28af91090a2d973f0bbc26754a49ba3188f",
  },
  plans: {
    names: [
      "execution_plan_role_defaults",
      "idx_prepared_execution_plans_list",
      "prepared_execution_plans",
    ],
    digest: "3deb8332c7d93dac041923253d03d6cc2e5266ec581ca2edb88d3302de984955",
  },
  runs: {
    names: [
      "execution_run_events",
      "execution_run_nodes",
      "execution_runs",
      "idx_execution_run_events_replay",
      "idx_execution_runs_list",
    ],
    digest: "672a09abbea60adcfba77d9e496ccd84eeb05d3aa1b100f30adb09bcc803e97b",
  },
  android: {
    names: [
      "android_share_revoked_approvals",
      "android_share_wait_queue",
      "idx_android_share_exclusive",
      "idx_android_share_fifo",
    ],
    digest: "da8f72efef1fed4610b694af8dc455dbd8d78cc5a5e8ed105afe9ab79d2afa98",
  },
  compatibility: {
    names: [
      "canicode_execution_evidence",
      "canicode_invocations",
      "execution_run_inputs",
      "execution_run_inputs_immutable",
      "execution_run_inputs_insert_once",
      "execution_run_revisions",
      "idx_canicode_evidence_child",
      "idx_canicode_evidence_pending",
      "idx_canicode_evidence_run",
      "idx_canicode_invocation_parent",
      "idx_canicode_invocation_project",
      "idx_execution_runs_prepared_plan",
    ],
    digest: "10fb26bc0f466a68a0090b44e00247b4cd010175b4684c71b9751da773e68030",
  },
};

interface SchemaHistory {
  readonly latestId: number;
  readonly operator: boolean;
  readonly hasPlans: boolean;
  readonly hasRuns: boolean;
}

// Offline maintenance can retain unrelated tables. Only fingerprint the server's own namespaces.
const serverTable =
  /^(?:agent|android|auth|autopilot|canicode|composer|core|deleted|execution|fleetix|issue|layout|mcp|orchestration|peer|pending|policy|prepared|projection|provider|pull|purged|scheduled|task|web|workflow)_/;

// 130 freezes the current search triggers. From there the common schema is identical on
// both branches, except for 133's deployed hub_acknowledged hotfix (handled by 134).
const baseSchemas = new Map<number, readonly [number, string]>([
  [130, [218, "3605c14dd1a86a96a769b24203531084f8ea4045fc18d508491ce9269fa907ba"]],
  [131, [219, "83943921afbb33b27fd99cef9975516fe68bcfb0e654b2a909ee1393184370d6"]],
  [132, [223, "c0482005e6abc1501086df95fe2b21c8ea5f2532b62bdb50d909e007c2dbe658"]],
  [133, [224, "568c0d04d93d3a2f2f98295aae4c656208a75cf9744be4fa2dec8814d1ef5c4a"]],
  [134, [224, "6adac09e3b6d8734a0b1a4d5acf4d3a17ece5d20edd7a430f8c762e0c87d0cba"]],
  [135, [250, "46ddfcaa5336674087f59d692788658c73a82cb3ea4b543f519372f29c1d5113"]],
  [136, [257, "9cbc1c99cd375f96d18541fcf2ce7e5b48e0db2158181fe8b0fc0620efb09602"]],
  [137, [258, "2bcbba8e8e01a0ebc967fe3c86cf2aabc13c53950d8fcf0a63800025b8d2fa66"]],
]);
const patchedJournal = "458ea40e1631811e98763e15a379fa806828307eb0fa061c3bfeef6705edd031";

export function migrationSchemaProblem(
  schema: ReadonlyArray<MigrationSchemaRow>,
  { latestId, operator, hasPlans, hasRuns }: SchemaHistory,
): Rejection | undefined {
  const objects = new Map(schema.map((row) => [row.name, row]));
  if (objects.size !== schema.length) {
    return reject("rejected_conflict", "Ambiguous database object names.");
  }
  objects.delete("effect_sql_migrations");
  if (latestId === 0 && objects.size > 0) {
    return reject("rejected_conflict", "Existing schema without migration history.");
  }
  if (latestId >= 138) {
    for (const row of schema) {
      const name = row.name.toLowerCase();
      if (!Object.hasOwn(runtimeIndexes, name)) continue;
      if (row.name !== name || migrationSchemaFingerprint([row]) !== runtimeIndexes[name]) {
        return reject("rejected_conflict", `Conflicting runtime index ${name}.`);
      }
      objects.delete(name);
    }
  }
  const complete = latestId >= 142;
  const hasSearch = schema.some(({ name }) => name.startsWith(search));
  if (latestId >= 55 && latestId < 130) {
    for (const name of [
      "orchestration_v2_legacy_imports",
      "orchestration_v2_projection_messages",
      "orchestration_v2_projection_threads",
    ]) {
      if (!objects.has(name)) return reject("rejected_missing_object", `Missing ${name}.`);
    }
    // Historical builds before 130 had only the three message triggers.
    if (hasSearch && latestId >= 69) {
      for (const suffix of ["insert", "update", "delete"]) {
        const name = `${search}_${suffix}`;
        if (!objects.has(name)) return reject("rejected_missing_object", `Missing ${name}.`);
      }
    }
  }
  const check = (key: keyof typeof groups, required: boolean) => {
    const group = groups[key];
    const rows: MigrationSchemaRow[] = [];
    for (const name of group.names) {
      const row = objects.get(name);
      if (required && !row) return reject("rejected_missing_object", `Missing ${name}.`);
      if (!required && row) return reject("rejected_conflict", `Unexpected ${name}.`);
      if (row) {
        rows.push(row);
        objects.delete(name);
      }
    }
    if (required && migrationSchemaFingerprint(rows) !== group.digest) {
      return reject("rejected_conflict", `Conflicting ${key} schema: ${group.names.join(", ")}.`);
    }
  };
  const problem =
    check("search", complete || (latestId >= 69 && hasSearch)) ??
    (latestId >= 130 ? check("triggers", complete || hasSearch) : undefined) ??
    (complete || operator ? check("operator", true) : check("originalShell", latestId >= 98)) ??
    check("composer", complete || (latestId >= 138 && !operator)) ??
    check("plans", complete || hasPlans) ??
    check("runs", complete || hasRuns) ??
    check("android", latestId >= 141) ??
    check("compatibility", complete);
  if (problem) return problem;
  // An interrupted Web Push reconciliation can already have 131's table at 130.
  const baseId =
    latestId === 130 && objects.has("web_push_subscriptions") ? 131 : Math.min(latestId, 137);
  const expected = baseSchemas.get(baseId);
  if (expected) {
    const base = [...objects.values()].filter(({ tableName }) => serverTable.test(tableName));
    if (base.length < expected[0]) {
      return reject("rejected_missing_object", `Incomplete schema through ${baseId}.`);
    }
    const digest = migrationSchemaFingerprint(base);
    if (digest !== expected[1] && !(baseId === 133 && digest === patchedJournal)) {
      return reject("rejected_conflict", `Conflicting schema through ${baseId}.`);
    }
  }
}

/** Both sync preflight and the Effect migrator supply the same read-only sqlite_schema snapshot. */
export function classifyMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  schema: ReadonlyArray<MigrationSchemaRow>,
  manifest: Manifest,
) {
  const ledger = classifyMigrationLedger(recorded, manifest);
  if (ledger.kind !== "accepted") return ledger;
  if (ledger.staleWebPush) {
    const table = schema.find(({ name }) => name === "web_push_subscriptions");
    if (!table) return reject("rejected_missing_object", "Missing web_push_subscriptions.");
    if (
      migrationSchemaFingerprint([table]) !==
      "eae7647a0d79cb89554068eaa0584363e5267dbad386f7a336566ba2d62e7011"
    ) {
      return reject("rejected_conflict", "Conflicting web_push_subscriptions schema.");
    }
  }
  return migrationSchemaProblem(schema, ledger) ?? ledger;
}
