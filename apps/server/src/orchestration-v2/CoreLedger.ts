// @effect-diagnostics nodeBuiltinImport:off - stable content identities shared with the native host.
import * as NodeCrypto from "node:crypto";
import type { Admission } from "./PolicySink.ts";
import type { ReadOnlyDelegation } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";

export const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
class CoreDenied extends Schema.TaggedError<CoreDenied>()("CoreDenied", {
  message: Schema.String,
}) {}
import type * as SqlClient from "effect/sql/SqlClient";

export const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(value, (_, v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : v,
      ),
    )
    .digest("hex");
export interface Attempt {
  key: string;
  hash: string;
  ordinal: number;
  taskId: string;
  epoch: number;
}
export const denied = (message: string) => Effect.fail(new CoreDenied({ message }));
export type Scope = {
  readonly isolation: "read_only" | "shared_workspace" | "worktree";
  readonly paths: readonly string[];
};

// No provider binds all writes to a delegated path list. A worktree changes
// the checkout, and plan mode changes interaction, not filesystem access.
export function isUnrestrictedWriteScope(scope: Scope): boolean {
  if (scope.isolation === "read_only") return false;
  if (scope.paths.length === 0) return scope.isolation === "worktree";
  return scope.paths.length === 1 && scope.paths[0] === ".";
}

export type Role = "main" | "coordinator" | "leaf" | "reviewer";
export interface Child {
  id: string;
  node: string;
  key: string;
  role: Exclude<Role, "main">;
  route: string;
  admission?: Admission;
  effort: string;
  grant: string | null;
  scope: Scope;
  readOnly?: ReadOnlyDelegation;
  permissions: string;
  capability: string;
  request: unknown;
}
export interface Grant {
  id: string;
  objective: string;
  thread: string;
  capability: string;
  binding: string;
  expires: string;
  authorization:
    | { kind: "setup" }
    | {
        kind: "effort";
        route: string;
        level: "max" | "persistent";
        ceiling: string;
        persistentRun?: string;
      };
}
export type Gate = {
  id: string;
  objective: string;
  revision: string;
  authority: string;
  kind: "human_approval" | "external_review" | "required_check" | "uncertain_operation";
};

// Bound once, inside EventSink. All commands use its connection and transaction context.
export function ledger(sql: SqlClient.SqlClient) {
  const objective = Effect.fn("Core.objective")(function* (id: string, revision: string) {
    yield* sql`INSERT INTO core_objective(objective_id,requirements_version,current_revision_id,status)
      VALUES(${id},'1.1',${revision},'open') ON CONFLICT(objective_id) DO NOTHING`;
  });
  const event = Effect.fn("Core.event")(function* (
    owner: string,
    key: string,
    kind: string,
    payload: unknown,
  ) {
    const body = encode(payload);
    const rows = yield* sql<{
      payload_json: string;
      objective_id: string;
      event_type: string;
    }>`SELECT payload_json,objective_id,event_type FROM core_event WHERE event_id=${key}`;
    if (rows[0]) {
      if (
        rows[0].payload_json !== body ||
        rows[0].objective_id !== owner ||
        rows[0].event_type !== kind
      )
        return yield* denied("IDEMPOTENCY_CONFLICT");
      return false;
    }
    yield* sql`INSERT INTO core_event(event_id,aggregate_id,aggregate_sequence,event_type,objective_id,occurred_at,actor_id,actor_type,correlation_id,policy_version,payload_json)
      SELECT ${key},${owner},COALESCE(MAX(aggregate_sequence),-1)+1,${kind},${owner},${yield* now},'server','core',${key},'1.1',${body} FROM core_event WHERE aggregate_id=${owner}`;
    return true;
  });
  const intent = Effect.fn("Core.intent")(function* (
    eventId: string,
    key: string,
    kind: string,
    body: unknown,
  ) {
    const payload = encode(body);
    yield* sql`INSERT INTO core_outbox(action_key,event_id,action_kind,payload_json,state,available_at)
      VALUES(${key},${eventId},${kind},${payload},'pending',${yield* now}) ON CONFLICT(action_key) DO NOTHING`;
    if (
      !(yield* sql`SELECT 1 FROM core_outbox WHERE action_key=${key} AND event_id=${eventId} AND action_kind=${kind} AND payload_json=${payload}`)
        .length
    )
      return yield* denied("IDEMPOTENCY_CONFLICT");
  });
  const task = Effect.fn("Core.task")(function* (id: string) {
    return (yield* sql<{
      role: Role;
      objective_id: string;
      work_item_id: string;
      session_generation: number;
      lease_epoch: number;
      permission_snapshot_ref: string;
      capability_snapshot_ref: string;
      model_route: string;
      state: string;
      persistent_run_id: string | null;
      authorization_expiry: string | null;
      effort_grant_id: string | null;
    }>`
      SELECT t.*,w.objective_id FROM core_task t JOIN core_work_item w USING(work_item_id) WHERE t.task_id=${id} AND w.active_task_id=t.task_id AND w.lease_epoch=t.lease_epoch`)[0];
  });
  const root = Effect.fn("Core.root")(function* (id: string, revision: string, route: string) {
    const existing = yield* task(id);
    if (existing) return existing.objective_id;
    yield* objective(id, revision);
    yield* sql`INSERT INTO core_work_item(work_item_id,objective_id,child_key,state,active_task_id,write_scope_json) VALUES(${id},${id},${id},'running',${id},'[]')`;
    yield* sql`INSERT INTO core_task(task_id,work_item_id,role,model_route,effort_level,tier_class,execution_profile_ref,state,lease_epoch,policy_pack_id,policy_version,capability_snapshot_ref,permission_snapshot_ref)
      VALUES(${id},${id},'main',${route},'medium','standard',${id},'running',0,'core','1.1',${route},${id})`;
    return id;
  });
  const issue = (issuer: string, g: Grant) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const auth = g.authorization;
        const time = yield* now;
        if (
          !issuer.trim() ||
          !g.binding ||
          !g.capability ||
          !(Date.parse(g.expires) > Date.parse(time)) ||
          (auth.kind === "effort" &&
            (!/^(0|[1-9]\d{0,18})$/.test(auth.ceiling) ||
              BigInt(auth.ceiling) > 9223372036854775807n))
        )
          return yield* denied("INVALID_GRANT");
        yield* objective(g.objective, g.objective);
        if (!(yield* event(g.objective, `issue:${g.id}`, "grant.issued", { issuer, g }))) return;
        yield* sql`INSERT INTO core_grant(grant_id,objective_id,scope_type,scope_id,grant_kind,effort_level,model_route,binding_digest,capability_snapshot_ref,approved_by,approved_at,expires_at,spend_ceiling_usd_micros,persistent_run_id)
      VALUES(${g.id},${g.objective},${auth.kind === "setup" ? "setup" : "thread"},${g.thread},${auth.kind},${auth.kind === "effort" ? auth.level : null},${auth.kind === "effort" ? auth.route : null},${g.binding},${g.capability},${issuer},${time},${DateTime.formatIso(DateTime.makeUnsafe(g.expires))},${auth.kind === "effort" ? auth.ceiling : null},${auth.kind === "effort" ? (auth.persistentRun ?? null) : null})`;
      }),
    );
  const revoke = (issuer: string, id: string) =>
    Effect.flatMap(
      now,
      (time) =>
        sql`UPDATE core_grant SET revoked_at=${time} WHERE grant_id=${id} AND approved_by=${issuer} AND revoked_at IS NULL RETURNING grant_id`,
    );
  const authorize = Effect.fn("Core.authorize")(function* (
    owner: string,
    parent: string,
    child: Child,
  ) {
    if (child.effort !== "max" && child.effort !== "persistent") return null;
    const time = yield* now;
    const [grant] = yield* sql<{
      expires_at: string;
      persistent_run_id: string | null;
    }>`SELECT expires_at,persistent_run_id FROM core_grant g JOIN core_objective o USING(objective_id)
      WHERE grant_id=${child.grant} AND grant_kind='effort' AND objective_id=${owner} AND scope_id=${parent} AND model_route=${child.route}
      AND capability_snapshot_ref=${child.capability} AND binding_digest=${child.permissions} AND effort_level=${child.effort}
      AND revoked_at IS NULL AND approved_at<=${time} AND expires_at>${time}
      AND (effort_level!='persistent' OR persistent_run_id IS NOT NULL)
      AND o.observed_usd_micros IS NOT NULL AND o.observed_usd_micros+o.reserved_usd_micros<g.spend_ceiling_usd_micros`;
    if (!grant) return yield* denied("AUTHORIZATION_REQUIRED");
    return grant;
  });
  const addGate = (g: Gate) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* objective(g.objective, g.revision);
        if (!(yield* event(g.objective, `gate:${g.id}`, "gate.required", g))) return;
        yield* sql`INSERT INTO core_gate(gate_id,objective_id,revision_id,kind,authority_ref,status) VALUES(${g.id},${g.objective},${g.revision},${g.kind},${g.authority},'pending')`;
      }),
    );
  const resolve = (
    actor: string,
    id: string,
    revision: string,
    evidence: string,
  ) => sql`UPDATE core_gate SET status='satisfied',resolved_by=${actor},resolution_evidence_ref=${evidence},version=version+1
    WHERE gate_id=${id} AND authority_ref=${actor} AND revision_id=${revision} AND status='pending' AND length(trim(${evidence}))>0
    AND EXISTS(SELECT 1 FROM core_objective o WHERE o.objective_id=core_gate.objective_id AND o.current_revision_id=${revision}) RETURNING gate_id`;
  const blockers = Effect.fn("Core.blockers")(function* (owner: string) {
    const gates = yield* sql<{
      gate_id: string;
    }>`SELECT gate_id FROM core_gate g JOIN core_objective o USING(objective_id) WHERE objective_id=${owner} AND (g.status!='satisfied' OR g.revision_id!=o.current_revision_id)`;
    const operations = yield* sql<{
      logical_operation_id: string;
    }>`SELECT logical_operation_id FROM core_operation WHERE objective_id=${owner} AND effect_state IN ('in_flight','uncertain')`;
    const work = yield* sql<{
      work_item_id: string;
    }>`SELECT work_item_id FROM core_work_item WHERE objective_id=${owner} AND group_id IS NOT NULL AND state NOT IN ('completed','cancelled','failed')`;
    return { gates, operations, work };
  });
  const rejectLaunch = (
    parent: string,
    commandId: string,
    childId: string,
    refusal: "provider_disabled" | "runtime_mode_refused" | null,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [launch] = yield* sql<{ group_id: string; objective_id: string }>`
          SELECT w.group_id,w.objective_id
          FROM core_task t JOIN core_work_item w ON w.active_task_id=t.task_id
          JOIN core_group g ON g.group_id=w.group_id
          JOIN core_outbox o ON o.action_key='launch:' || t.task_id AND o.event_id=w.group_id
          LEFT JOIN orchestration_command_receipts r ON r.command_id=${commandId}
          WHERE t.task_id=${childId} AND t.parent_task_id=${parent}
            AND t.state='launching' AND o.action_kind='delegate' AND o.delivery_attempts=1
            AND ((w.state='reserved' AND o.state='in_flight' AND w.lease_epoch=t.lease_epoch)
              OR (g.state='blocked' AND w.state='blocked' AND o.state='uncertain'
                AND w.lease_epoch=t.lease_epoch+1))
            AND (r.command_id IS NULL AND ${refusal} IS NOT NULL
              OR r.status='rejected' AND r.aggregate_kind='thread' AND r.aggregate_id=${parent}
                AND r.command_type='delegated_task.request')
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id=t.task_id)`;
        if (!launch) return;
        const { group_id: group, objective_id: owner } = launch;
        const affected = yield* sql<{ task_id: string }>`
          SELECT t.task_id FROM core_task t
          JOIN core_work_item w ON w.active_task_id=t.task_id
          JOIN core_outbox o ON o.action_key='launch:' || t.task_id AND o.event_id=w.group_id
          WHERE w.group_id=${group} AND t.parent_task_id=${parent}
            AND o.action_kind='delegate' AND (t.task_id=${childId}
              OR (w.state='reserved' AND w.lease_epoch=t.lease_epoch
                AND t.state='reserved' AND o.state='pending' AND o.delivery_attempts=0))
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id=t.task_id)
          ORDER BY t.task_id`;
        const evidence = `launch-rejected:${childId}`;
        yield* event(owner, evidence, "delegation.launch_rejected", {
          childId,
          commandId,
          refusal,
          unlaunched: affected.flatMap(({ task_id }) => (task_id === childId ? [] : [task_id])),
        });
        for (const { task_id: id } of affected) {
          const state = id === childId ? "failed" : "cancelled";
          yield* sql`UPDATE core_work_item SET state=${state},lease_epoch=lease_epoch+(state='reserved') WHERE active_task_id=${id}`;
          yield* sql`UPDATE core_task SET state=${state} WHERE task_id=${id}`;
          yield* sql`UPDATE core_outbox SET state='dead',receipt_ref=${evidence} WHERE action_key=${`launch:${id}`}`;
          yield* sql`DELETE FROM core_gate WHERE gate_id=${`inspection:${id}`} AND objective_id=${owner}
            AND kind='required_check' AND authority_ref='primary' AND status IN ('pending','stale')`;
          const [cycle] = yield* sql<{ review_cycle_id: string }>`
            DELETE FROM core_review_cycle WHERE reviewer_task_id=${id} AND objective_id=${owner}
              AND state='reserved' AND finding_report_ref IS NULL RETURNING review_cycle_id`;
          // Material risk still requires review, but this launch used no review pass.
          if (cycle)
            yield* sql`UPDATE core_outbox SET state='pending',receipt_ref=NULL
              WHERE action_key=${cycle.review_cycle_id} AND action_kind='policy.review'
                AND state='acknowledged' AND receipt_ref=${id}`;
        }
        yield* sql`UPDATE core_group SET state='failed' WHERE group_id=${group}
          AND state IN ('reserved','running')
          AND NOT EXISTS (SELECT 1 FROM core_work_item WHERE group_id=${group}
            AND state NOT IN ('completed','cancelled','failed'))`;
      }),
    );
  const start = (taskId: string, epoch: number, kind: string, request: unknown) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* task(taskId);
        if (!current || current.lease_epoch !== epoch) return yield* denied("STALE_OWNER");
        const key = digest([current.work_item_id, kind]);
        const hash = digest(request);
        yield* sql`INSERT INTO core_operation(logical_operation_id,objective_id,work_item_id,operation_kind,request_sha256,effect_state)
      VALUES(${key},${current.objective_id},${current.work_item_id},${kind},${hash},'not_started') ON CONFLICT DO NOTHING`;
        const [claim] = yield* sql<{
          ordinal: number;
        }>`UPDATE core_operation SET transient_retries_used=transient_retries_used+(effect_state!='not_started'),effect_state='in_flight',version=version+1
      WHERE logical_operation_id=${key} AND request_sha256=${hash} AND (effect_state='not_started' OR (transient_retries_used<retry_limit AND
      ((effect_state='failed_no_effect' AND replay_evidence_kind='verified_no_effect') OR (effect_state='uncertain' AND replay_evidence_kind='provider_idempotency')))) RETURNING transient_retries_used AS ordinal`;
        if (!claim) return yield* denied("REPLAY_DENIED");
        yield* sql`INSERT INTO core_attempt(attempt_id,logical_operation_id,task_id,attempt_ordinal,state) VALUES(${`${key}:${claim.ordinal}`},${key},${taskId},${claim.ordinal},'sent')`;
        return { key, hash, ordinal: claim.ordinal, taskId, epoch };
      }),
    );
  const finish = (
    attempt: Attempt,
    proof: {
      adapter: string;
      ref: string;
      kind: "verified_no_effect" | "provider_idempotency" | "confirmed_receipt";
    } | null,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        if (
          (yield* task(attempt.taskId))?.lease_epoch !== attempt.epoch ||
          (proof && (!proof.adapter.trim() || !proof.ref.trim()))
        )
          return yield* denied("INVALID_RECEIPT");
        const state =
          proof?.kind === "confirmed_receipt"
            ? "succeeded"
            : proof?.kind === "verified_no_effect"
              ? "failed_no_effect"
              : "uncertain";
        const updated =
          yield* sql`UPDATE core_operation SET effect_state=${state},replay_evidence_kind=${proof?.kind ?? null},replay_evidence_ref=${proof?.ref ?? null},evidence_adapter_id=${proof?.adapter ?? null},version=version+1
      WHERE logical_operation_id=${attempt.key} AND request_sha256=${attempt.hash} AND transient_retries_used=${attempt.ordinal} AND effect_state='in_flight' RETURNING logical_operation_id`;
        if (!updated.length) return yield* denied("STALE_ATTEMPT");
        yield* sql`UPDATE core_attempt SET state=${state === "failed_no_effect" ? "failed" : state},receipt_ref=${proof?.ref ?? null} WHERE attempt_id=${`${attempt.key}:${attempt.ordinal}`}`;
      }),
    );
  const advance = (owner: string, revision: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE core_objective SET current_revision_id=${revision},version=version+1 WHERE objective_id=${owner} AND current_revision_id!=${revision}`;
        yield* sql`UPDATE core_gate SET status='stale',version=version+1 WHERE objective_id=${owner} AND revision_id!=${revision} AND status='satisfied'`;
      }),
    );
  const account = Effect.fn("Core.account")(function* (owner: string, observed: string) {
    if (!/^(0|[1-9]\d{0,18})$/.test(observed) || BigInt(observed) > 9223372036854775807n)
      return yield* denied("INVALID_AMOUNT");
    yield* sql`UPDATE core_objective SET observed_usd_micros=CAST(${observed} AS INTEGER)
      WHERE objective_id=${owner} AND COALESCE(observed_usd_micros,0)<=CAST(${observed} AS INTEGER)`;
  });
  const replace = (oldId: string, epoch: number, child: Child, stoppedReceipt: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const old = yield* task(oldId);
        if (
          !old ||
          old.lease_epoch !== epoch ||
          !stoppedReceipt.trim() ||
          old.role !== child.role ||
          old.permission_snapshot_ref !== child.permissions
        )
          return yield* denied("STALE_OWNER");
        const [row] = yield* sql<{
          parent_task_id: string;
        }>`SELECT parent_task_id FROM core_task WHERE task_id=${oldId} AND parent_task_id IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM core_operation WHERE work_item_id=${old.work_item_id} AND effect_state IN ('in_flight','uncertain'))`;
        if (!row) return yield* denied("RECONCILIATION_REQUIRED");
        const grant = yield* authorize(old.objective_id, row.parent_task_id, child);
        const key = `replace:${oldId}`;
        yield* event(old.objective_id, key, "task.replaced", {
          oldId,
          stoppedReceipt,
          next: child.id,
        });
        const claim =
          yield* sql`UPDATE core_work_item SET active_task_id=${child.id},lease_epoch=lease_epoch+1,state='reserved'
      WHERE work_item_id=${old.work_item_id} AND state IN ('running','replacing','verifying','reserved') AND write_scope_json=${encode(child.scope)} RETURNING work_item_id`;
        if (!claim.length) return yield* denied("STALE_OWNER");
        yield* sql`UPDATE core_task SET state='replaced' WHERE task_id=${oldId}`;
        yield* sql`INSERT INTO core_task(task_id,work_item_id,parent_task_id,replaces_task_id,role,model_route,effort_level,effort_grant_id,persistent_run_id,authorization_expiry,tier_class,execution_profile_ref,state,lease_epoch,policy_pack_id,policy_version,capability_snapshot_ref,permission_snapshot_ref)
      SELECT ${child.id},work_item_id,parent_task_id,task_id,role,${child.route},${child.effort},${grant ? child.grant : null},${grant?.persistent_run_id ?? null},${grant?.expires_at ?? null},tier_class,${child.node},'reserved',lease_epoch+1,policy_pack_id,policy_version,${child.capability},permission_snapshot_ref FROM core_task WHERE task_id=${oldId}`;
        yield* intent(key, `launch:${child.id}`, "delegate", child);
      }),
    );
  return {
    root,
    event,
    intent,
    task,
    issue,
    revoke,
    authorize,
    addGate,
    resolve,
    blockers,
    rejectLaunch,
    start,
    finish,
    advance,
    account,
    replace,
  };
}
