import {
  isRuntimeModeAbove,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import {
  IsolatedDelegation,
  isolatedDelegationRuntimeMode,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { CanicodeNativeClient } from "../native/CanicodeNativeClient.ts";
import { coreDecision, type wireTurn } from "../native/NativeProtocol.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  denied,
  digest,
  encode,
  ledger,
  now,
  isUnrestrictedWriteScope,
  type Attempt,
  type Child,
  type Role,
} from "./CoreLedger.ts";
import { Admission, policySink, type ReviewScope } from "./PolicySink.ts";

interface Batch {
  id: string;
  parent: string;
  revision: string;
  children: readonly Child[];
  grouped: boolean;
}
type Method =
  | "before_delegate_task"
  | "before_thread_settle"
  | "on_turn_completed"
  | "on_verification_result";
const terminal = ["completed", "cancelled", "failed", "blocked"];
const decodeDecision = Schema.decodeEffect(Schema.fromJsonString(coreDecision));
const unavailable = {
  decision: "error",
  code: "POLICY_UNAVAILABLE",
  implementation: "builtin",
  result: null,
} as const;
const writeScope = Schema.Struct({
  isolation: Schema.Literals(["shared_workspace", "worktree", "read_only"]),
  paths: Schema.Array(Schema.String),
});
const decodeWriteScope = Schema.decodeEffect(Schema.fromJsonString(writeScope));
const decodeChild = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      node: Schema.String,
      key: Schema.String,
      role: Schema.Literals(["leaf", "reviewer", "coordinator"]),
      route: Schema.String,
      admission: Schema.optionalKey(Admission),
      effort: Schema.String,
      grant: Schema.NullOr(Schema.String),
      scope: writeScope,
      worker: Schema.optionalKey(IsolatedDelegation),
      permissions: Schema.String,
      capability: Schema.String,
      request: Schema.Unknown,
    }),
  ),
);
const policy = "1.1";
const decodeSetupDispositions = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        objective: Schema.String,
        revision: Schema.String,
        thread: Schema.String,
        binding: Schema.String,
        issuer: Schema.String,
        expires: Schema.String,
        uncertain: Schema.optionalKey(
          Schema.Struct({
            kind: Schema.Literal("verified_no_effect"),
            operation: Schema.String,
            attempt: Schema.String,
            evidence: Schema.String,
          }),
        ),
      }),
    ),
  ),
);
export const checkpointRequired = (message: string) =>
  /\b(?:HARD_)?CHECKPOINT_REQUIRED\b/.test(message);

function matchesScope(scope: Child["scope"], worker: IsolatedDelegation, role: Role) {
  const binding = worker.scope;
  if (binding && binding.role !== role) return false;
  if (scope.isolation === "read_only")
    return !scope.paths.length && !binding?.mounts.length && role !== "coordinator";
  return (
    scope.isolation === "shared_workspace" &&
    role !== "reviewer" &&
    scope.paths.length > 0 &&
    binding?.mounts.length === scope.paths.length &&
    binding.mounts.every(({ path }, i) => path === scope.paths[i] && path !== ".")
  );
}

function withinParent(parent: IsolatedDelegation, child: Child) {
  const worker = child.worker;
  const scope = parent.scope;
  return (
    scope?.role === "coordinator" &&
    worker?.scope !== undefined &&
    worker.projectId === parent.projectId &&
    worker.cwd === parent.cwd &&
    worker.directoryId === parent.directoryId &&
    worker.instanceId === parent.instanceId &&
    worker.model === parent.model &&
    worker.launcher === parent.launcher &&
    !isRuntimeModeAbove(
      isolatedDelegationRuntimeMode(worker),
      isolatedDelegationRuntimeMode(parent),
    ) &&
    worker.scope.mounts.every(({ path }) =>
      scope.mounts.some((root) => path === root.path || path.startsWith(`${root.path}/`)),
    )
  );
}

function validateChildren(role: Role, children: readonly Child[]) {
  if (role !== "main" && role !== "coordinator") return "DELEGATION_DENIED";
  if (!children.length || children.length > 32) return "INVALID_BATCH";
  const keys = new Set<string>();
  const sharedPaths: { path: string; owner: Child }[] = [];
  for (const child of children) {
    if (
      role === "coordinator" &&
      child.role !== "leaf" &&
      !(child.role === "reviewer" && child.scope.isolation === "read_only" && child.worker?.scope)
    )
      return "DELEGATION_DENIED";
    if (
      child.worker &&
      (!matchesScope(child.scope, child.worker, child.role) ||
        child.worker.threadId !== child.id ||
        child.permissions !== digest({ scope: child.scope, worker: child.worker }))
    )
      return "WRITE_SCOPE_UNSUPPORTED";
    if (!child.key.trim() || keys.has(child.key)) return "INVALID_CHILD";
    keys.add(child.key);
    if (
      !child.route.trim() ||
      !["low", "medium", "high", "xhigh", "max", "persistent"].includes(child.effort)
    )
      return "CAPABILITY_UNSUPPORTED";
    if (child.scope.isolation === "shared_workspace" && !child.scope.paths.length)
      return "INVALID_WRITE_SCOPE";
    if (child.scope.isolation === "read_only" && child.scope.paths.length)
      return "INVALID_WRITE_SCOPE";
    if (child.scope.paths.length > 128) return "INVALID_WRITE_SCOPE";
    for (const raw of child.scope.paths) {
      const path = raw.replace(/\/+$/, "").toLowerCase();
      if (path.length > 4096) return "INVALID_WRITE_SCOPE";
      if (
        path !== "." &&
        (/[\\:*?\x00[]/.test(path) ||
          path.split("/").some((p) => !p || p.trim() !== p || p === "." || p === ".."))
      )
        return "INVALID_WRITE_SCOPE";
      if (child.scope.isolation !== "shared_workspace") continue;
      for (const { path: other, owner } of sharedPaths) {
        // An unbound workspace may overlap any checkout. Only a pair of
        // distinct, pinned directory identities proves the paths are disjoint.
        if (
          owner.worker?.directoryId &&
          child.worker?.directoryId &&
          owner.worker.directoryId !== child.worker.directoryId
        )
          continue;
        if (
          owner.key !== child.key &&
          (path === "." ||
            other === "." ||
            path === other ||
            path.startsWith(`${other}/`) ||
            other.startsWith(`${path}/`))
        )
          return "WRITE_SCOPE_CONFLICT";
      }
      sharedPaths.push({ path, owner: child });
    }
  }
  return null;
}

export class CoreSink {
  readonly ledger;
  readonly checkDelegatedRuntime;
  readonly launchingWorker;
  readonly hasRestrictedScope;
  readonly recordUsage;
  readonly policy;
  readonly reserve;
  readonly accepted;
  readonly launch;
  readonly delivery;
  readonly heldSuccessors;
  readonly expire;
  readonly prepareSettlement;
  readonly project;
  readonly observe;
  readonly checkpoint;
  readonly verify;
  readonly setup;
  readonly recordSetup;
  readonly logSetup;
  readonly finishSetup;
  constructor(sql: SqlClient.SqlClient, native?: CanicodeNativeClient["Service"]) {
    const db = ledger(sql);
    this.ledger = db;
    this.recordUsage = (
      thread: string,
      instance: string,
      requests: typeof wireTurn.Type.requests,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          // A fenced or replaced task still owns its provider requests, but cannot execute.
          const [task] = yield* sql<{ objective_id: string }>`
            SELECT w.objective_id FROM core_task t JOIN core_work_item w USING(work_item_id)
            WHERE t.task_id=${thread}`;
          const owner = task?.objective_id ?? (yield* db.root(thread, thread, instance));
          for (const { requestId, usage } of requests) {
            const id = `usage:${digest([instance, requestId])}`;
            if (
              !(yield* db.event(owner, id, "usage.recorded", {
                thread,
                instance,
                requestId,
                usage,
              }))
            )
              continue;
            yield* sql`INSERT INTO core_usage(usage_id,route_instance_id,provider_request_id,task_id,objective_id,
          telemetry_json,input_tokens,cached_input_tokens,output_tokens,cost_kind)
          VALUES(${id},${instance},${requestId},${thread},${owner},${encode(usage)},${usage.inputTokens},
            ${usage.cachedReadTokens},${usage.outputTokens},'unknown')`;
          }
        }),
      );
    const pack = policySink(sql, db, native);
    this.policy = pack;
    // Completion may release the lease before its checkpoint effect runs.
    this.hasRestrictedScope = Effect.fn("Core.hasRestrictedScope")(function* (thread: string) {
      const [row] = yield* sql<{ write_scope_json: string }>`
        SELECT w.write_scope_json FROM core_task t JOIN core_work_item w USING(work_item_id)
        WHERE t.task_id=${thread} AND t.role!='main'`;
      return (
        row !== undefined &&
        !isUnrestrictedWriteScope(yield* decodeWriteScope(row.write_scope_json))
      );
    });
    // Queued or resumed children may have been admitted by an older server.
    // A fenced task must not be mistaken for an ordinary, unscoped thread.
    const checkWorker = Effect.fn("Core.checkWorker")(function* (
      thread: string,
      state: "in_flight" | "acknowledged",
    ) {
      const [binding] = yield* sql<{
        current: number;
        role: Role;
        write_scope_json: string;
        payload_json: string | null;
        has_worker: number;
        permission_snapshot_ref: string;
      }>`
        SELECT w.write_scope_json, t.role, t.permission_snapshot_ref,
          CASE WHEN o.state=${state} THEN o.payload_json END AS payload_json,
          (json_type(o.payload_json, '$.worker') IS NOT NULL OR
           json_type(o.payload_json, '$.readOnly') IS NOT NULL) AS has_worker,
          (w.active_task_id=t.task_id AND w.lease_epoch=t.lease_epoch) AS current
        FROM core_task t JOIN core_work_item w USING(work_item_id)
        LEFT JOIN core_outbox o ON o.action_key='launch:' || t.task_id
        WHERE t.task_id=${thread} AND t.role!='main'`;
      if (!binding) return;
      if (!binding.current) return yield* denied("STALE_OWNER");
      const scope = yield* decodeWriteScope(binding.write_scope_json);
      if (isUnrestrictedWriteScope(scope) && !binding.has_worker) return;
      if (!binding.payload_json) return yield* denied("WRITE_SCOPE_UNSUPPORTED");
      const child = yield* decodeChild(binding.payload_json);
      const worker = child.worker;
      if (
        !worker ||
        child.role !== binding.role ||
        !matchesScope(scope, worker, binding.role) ||
        child.id !== thread ||
        worker.threadId !== thread ||
        digest(child.scope) !== digest(scope) ||
        digest({ scope, worker }) !== binding.permission_snapshot_ref
      )
        return yield* denied("WRITE_SCOPE_UNSUPPORTED");
      return worker;
    });
    // Dispatch binds the checkout before thread.created acknowledges the launch.
    // Provider sessions still require the acknowledged receipt.
    this.launchingWorker = (thread: string) => checkWorker(thread, "in_flight");
    const checkRuntime = (thread: string) => checkWorker(thread, "acknowledged");
    this.checkDelegatedRuntime = checkRuntime;
    const context = Effect.fn("Core.context")(function* (thread: string) {
      const task = yield* db.task(thread);
      return {
        owner: task?.objective_id ?? thread,
        role: task?.role ?? "main",
        item: task?.work_item_id ?? thread,
      };
    });
    const evaluate = Effect.fn("Core.evaluate")(function* (
      method: Method,
      id: string,
      thread: string,
      data: object,
      profiles: object = {},
      permissions: object = {},
      admission?: object,
      checkoutIds?: Readonly<Record<string, string>>,
    ) {
      const { owner, role } = yield* context(thread);
      const state = {
        depth: role === "main" ? 0 : role === "coordinator" ? 1 : 2,
        ...data,
        ...(checkoutIds && { checkout_ids: checkoutIds }),
      };
      const snapshots = {
        [digest(profiles)]: profiles,
        [digest(permissions)]: permissions,
        [digest(state)]: state,
        ...(admission ? { admission } : {}),
      };
      const callId = `${method}:${id}`;
      const start = yield* Clock.currentTimeMillis;
      const ctx = {
        schema_version: policy,
        hook_call_id: callId,
        event_id: id,
        objective_id: owner,
        caller_task_id: thread,
        caller_role: role,
        policy_version: policy,
        capability_snapshot_ref: digest(profiles),
        permission_snapshot_ref: digest(permissions),
        state_snapshot_ref: digest(state),
        deadline_unix_ms: start + 5000,
      };
      const call = { jsonrpc: "2.0", id: callId, method, params: { ctx, ...data } };
      const hash = digest({ method, thread, owner, role, snapshots });
      const [old] = yield* sql<{
        request_sha256: string;
        decision_ref: string;
      }>`SELECT request_sha256,decision_ref FROM core_hook_audit WHERE hook_call_id=${callId}`;
      if (old && old.request_sha256 !== hash) return yield* denied("IDEMPOTENCY_CONFLICT");
      let result: typeof coreDecision.Type;
      if (old) {
        result = yield* decodeDecision(old.decision_ref);
      } else if (native?.hasTransport) {
        result = yield* native
          .invokeCore({ call, snapshots })
          .pipe(Effect.orElseSucceed(() => unavailable));
      } else {
        const env = yield* HostProcess.Environment;
        result =
          env.CANICODE_POLICY_PACK !== undefined ||
          env.CANICODE_CORE_PLUGIN !== undefined ||
          env.CANICODE_CORE_RULES !== undefined
            ? unavailable
            : {
                decision:
                  method === "on_turn_completed"
                    ? "ack"
                    : method === "on_verification_result"
                      ? "follow_up"
                      : "allow",
                implementation: "builtin",
                code: "CORE_ONLY",
                result: method === "on_verification_result" ? [] : null,
              };
      }
      const elapsed = (yield* Clock.currentTimeMillis) - start;
      const audit = Effect.gen(function* () {
        if (old) return;
        yield* db.event(owner, callId, method, { hash, call, result });
        yield* sql`INSERT INTO core_hook_audit(hook_audit_id,hook_call_id,event_id,hook_name,implementation_id,implementation_kind,policy_version,request_sha256,decision_kind,decision_ref,duration_ms,created_at)
          VALUES(${callId},${callId},${callId},${method},${result.implementation},${result.implementation},${policy},${hash},${result.decision},${encode(result)},${elapsed},${yield* now})`;
      });
      return { owner, result, audit, callId };
    });
    const reserve = Effect.fn("Core.reserve")(function* (batch: Batch) {
      const { owner, role } = yield* context(batch.parent);
      const parent = role === "coordinator" ? yield* checkRuntime(batch.parent) : undefined;
      if (
        role === "coordinator" &&
        batch.children.some((c) =>
          parent ? !withinParent(parent, c) : c.role !== "leaf" || !!c.worker,
        )
      )
        return yield* denied("DELEGATION_DENIED");
      const problem = validateChildren(role, batch.children);
      if (problem) return yield* denied(problem);
      const permissions = batch.children.map((c) => c.permissions);
      const profiles = Object.fromEntries(
        batch.children.map((c) => [
          c.key,
          {
            capability_id: c.capability,
            route_id: c.route,
            allowed_roles:
              role !== "coordinator"
                ? ["leaf", "reviewer", "coordinator"]
                : parent
                  ? ["leaf", "reviewer"]
                  : ["leaf"],
            allowed_efforts: [c.effort],
            tier_class: "standard",
            requires_grant: ["max", "persistent"].includes(c.effort),
            max_review_passes: 1,
            available: true,
            version: c.capability,
          },
        ]),
      );
      const req = {
        schema_version: policy,
        dispatch_key: batch.id,
        objective_id: owner,
        parent_task_id: batch.parent,
        wake_policy: batch.grouped ? "group_all" : "per_child",
        brief: {
          objective: owner,
          constraints: permissions,
          input_artifact_refs: [],
          acceptance_checks: [],
          deliverable: "task result",
          baseline_revision_id: batch.revision,
          permission_profile_ref: digest(permissions),
        },
        children: batch.children.map((c) => ({
          child_key: c.key,
          title: c.key,
          role: c.role,
          target: { kind: "explicit", route_id: c.route, effort: c.effort, grant_ref: c.grant },
          extra: digest(c.request),
          write_scope: c.scope,
        })),
      };
      const hook = yield* evaluate(
        "before_delegate_task",
        batch.id,
        batch.parent,
        { req },
        profiles,
        permissions,
        batch.children.some((c) => c.admission)
          ? Object.fromEntries(batch.children.map((c) => [c.key, c.admission]))
          : undefined,
        batch.children.some((c) => c.worker?.scope)
          ? Object.fromEntries(
              batch.children.flatMap((c) =>
                c.worker?.scope ? [[c.key, c.worker.directoryId]] : [],
              ),
            )
          : undefined,
      );
      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          if ((yield* db.root(batch.parent, batch.revision, batch.parent)) !== owner)
            return "STALE_OWNER";
          if (parent && digest(yield* checkRuntime(batch.parent)) !== digest(parent))
            return "STALE_OWNER";
          yield* hook.audit;
          if (hook.result.decision !== "allow") return hook.result.code;
          if (!(yield* db.event(owner, batch.id, "delegation.reserved", { digest: digest(batch) })))
            return null;
          yield* pack.checkCapacity(owner, batch.children);
          yield* sql`INSERT INTO core_group(group_id,objective_id,dispatch_key,request_sha256,state,wake_policy,deadline_at)
          VALUES(${batch.id},${owner},${batch.id},${digest(batch)},'reserved',${req.wake_policy},${DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }))})`;
          for (const c of batch.children) {
            if (c.role === "coordinator") {
              // Include reservations made earlier in this transaction as well as prior batches.
              const prior = yield* sql`
                SELECT 1 FROM core_task t LEFT JOIN core_outbox o ON o.action_key='launch:' || t.task_id
                WHERE t.parent_task_id=${batch.parent} AND t.role='coordinator' AND (
                  ${c.worker?.directoryId ?? null} IS NULL OR
                  json_extract(o.payload_json, '$.worker.scope.role') IS NOT 'coordinator' OR
                  (t.state NOT IN ('completed','failed','cancelled','blocked') AND
                    (json_extract(o.payload_json, '$.worker.directoryId') = ${c.worker?.directoryId ?? null} OR
                     json_extract(o.payload_json, '$.worker.projectId') = ${c.worker?.projectId ?? null}))
                ) LIMIT 1`;
              if (prior.length) return yield* denied("DELEGATION_DENIED");
            }
            const grant = yield* db.authorize(owner, batch.parent, c);
            yield* sql`INSERT INTO core_work_item(work_item_id,objective_id,group_id,child_key,state,active_task_id,write_scope_json) VALUES(${c.id},${owner},${batch.id},${c.key},'reserved',${c.id},${encode(c.scope)})`;
            yield* sql`INSERT INTO core_task(task_id,work_item_id,parent_task_id,role,model_route,effort_level,effort_grant_id,persistent_run_id,authorization_expiry,tier_class,execution_profile_ref,state,lease_epoch,policy_pack_id,policy_version,capability_snapshot_ref,permission_snapshot_ref)
            VALUES(${c.id},${c.id},${batch.parent},${c.role},${c.route},${c.effort},${grant ? c.grant : null},${grant?.persistent_run_id ?? null},${grant?.expires_at ?? null},'standard',${c.node},'reserved',0,${c.admission?.pack ?? "core"},${c.admission?.version ?? policy},${c.capability},${c.permissions})`;
            if (c.admission) yield* pack.record(owner, c, c.admission);
            yield* db.intent(batch.id, `launch:${c.id}`, "delegate", c);
          }
          return null;
        }),
      );
      if (outcome) return yield* denied(outcome);
    });
    this.reserve = reserve;
    this.accepted = Effect.fn("Core.accepted")(function* (id: string, request: unknown) {
      const [row] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM core_outbox WHERE action_key=${`launch:${id}`} AND state='acknowledged'`;
      if (!row) return yield* denied("RECONCILIATION_REQUIRED");
      const child = yield* decodeChild(row.payload_json);
      if (child.id !== id || digest(child.request) !== digest(request))
        return yield* denied("IDEMPOTENCY_CONFLICT");
      return child;
    });
    const requireSetupApproval = Effect.fn("Core.requireSetupApproval")(function* (
      thread: string,
      owner: string,
    ) {
      const id = `setup:${thread}`;
      if ((yield* sql`SELECT 1 FROM core_gate WHERE gate_id=${id}`).length) return;
      const [objective] = yield* sql<{ current_revision_id: string }>`
        SELECT current_revision_id FROM core_objective WHERE objective_id=${owner}`;
      if (!objective) return yield* denied("STALE_OWNER");
      yield* db.addGate({
        id,
        objective: owner,
        revision: objective.current_revision_id,
        kind: "human_approval",
        authority: "setup-approver",
      });
    });
    const reconcileSetup = Effect.fn("Core.reconcileSetup")(function* (
      owner: string,
      scope?: { thread: string; stopEvidence?: string },
    ) {
      const config = (yield* HostProcess.Environment).CANICODE_SETUP_DISPOSITIONS;
      const dispositions = config
        ? yield* decodeSetupDispositions(config).pipe(Effect.orElseSucceed(() => []))
        : [];
      const time = yield* Clock.currentTimeMillis;
      if (dispositions.some((entry) => entry.uncertain)) {
        const uncertain = yield* sql<{
          revision: string;
          thread: string;
          binding: string;
          operation: string;
          attempt: string;
          result: string;
          stopped: string | null;
        }>`SELECT o.current_revision_id AS revision,t.task_id AS thread,r.closure_sha256 AS binding,
          op.logical_operation_id AS operation,a.attempt_id AS attempt,r.evidence_ref AS result,
          CASE WHEN s.status IN ('completed','failed','cancelled','interrupted')
            THEN 'subagent:' || s.subagent_id || ':' || s.completed_at END AS stopped
        FROM core_objective o JOIN core_operation op USING(objective_id)
        JOIN core_setup_run r ON r.logical_operation_id=op.logical_operation_id
          AND r.work_item_id=op.work_item_id AND r.required=1 AND r.status='uncertain'
        JOIN core_attempt a ON a.logical_operation_id=op.logical_operation_id
          AND a.attempt_ordinal=op.transient_retries_used AND a.state='uncertain'
        JOIN core_task t ON t.task_id=a.task_id AND t.work_item_id=op.work_item_id AND t.role!='main'
        JOIN core_grant sg ON sg.grant_id=r.setup_grant_id AND sg.objective_id=o.objective_id
          AND sg.scope_type='setup' AND sg.scope_id=t.task_id AND sg.grant_kind='setup'
          AND sg.binding_digest=r.closure_sha256 AND sg.capability_snapshot_ref=t.permission_snapshot_ref
        LEFT JOIN orchestration_v2_projection_subagents s ON s.subagent_id=t.execution_profile_ref
          AND s.thread_id=t.parent_task_id AND s.child_thread_id=t.task_id AND s.origin='app_owned'
        WHERE o.objective_id=${owner} AND op.operation_kind='worktree_setup'
          AND op.effect_state='uncertain' AND r.evidence_ref='setup-result:' || a.attempt_id
          AND (${scope?.thread ?? null} IS NULL OR t.task_id=${scope?.thread ?? null})`;
        for (const {
          revision,
          thread,
          binding,
          operation,
          attempt,
          result,
          stopped,
        } of uncertain) {
          const stop = scope?.stopEvidence ?? stopped;
          if (!stop) continue;
          const entry = dispositions.find(
            (entry) =>
              entry.objective === owner &&
              entry.revision === revision &&
              entry.thread === thread &&
              entry.binding === binding &&
              entry.issuer.trim() &&
              Date.parse(entry.expires) > time &&
              entry.uncertain?.operation === operation &&
              entry.uncertain.attempt === attempt &&
              entry.uncertain.evidence.trim(),
          );
          if (!entry?.uncertain) continue;
          const gate = `setup:${thread}`;
          const receipt = `setup-disposition:${digest([entry, stop])}`;
          yield* db.event(owner, receipt, "setup.disposed", {
            gate,
            revision,
            thread,
            binding,
            operation,
            attempt,
            result,
            stop,
            reason: "host_verified_no_effect",
            evidence: entry.uncertain.evidence,
            issuer: entry.issuer,
          });
          // Operator cleanup retires this attempt; it never grants another execution.
          yield* sql`UPDATE core_operation SET effect_state='failed_no_effect',
            replay_evidence_kind='verified_no_effect',replay_evidence_ref=${receipt},
            evidence_adapter_id='setup',retry_limit=transient_retries_used,version=version+1
            WHERE logical_operation_id=${operation} AND effect_state='uncertain'`;
          yield* sql`UPDATE core_attempt SET state='cancelled',receipt_ref=${receipt}
            WHERE attempt_id=${attempt} AND state='uncertain'`;
          yield* sql`UPDATE core_setup_run SET status='cancelled',evidence_ref=${receipt}
            WHERE logical_operation_id=${operation} AND status='uncertain'`;
          const [gateRow] = yield* sql`UPDATE core_gate SET revision_id=${revision},status='pending'
            WHERE gate_id=${gate} AND objective_id=${owner} AND kind='human_approval'
              AND authority_ref='setup-approver' AND status IN ('pending','stale') RETURNING gate_id`;
          if (gateRow && !(yield* db.resolve("setup-approver", gate, revision, receipt)).length)
            return yield* denied("STALE_REVISION");
        }
      }
      const candidates = yield* sql<{
        gate_id: string;
        objective_id: string;
        current_revision_id: string;
        task_id: string;
        binding: string;
        status: string;
        stopped: string | null;
        completed: string | null;
        success: string | null;
        previous: string | null;
      }>`SELECT g.gate_id,g.objective_id,o.current_revision_id,t.task_id,
          r.closure_sha256 AS binding,r.status,
          CASE WHEN t.state='replaced' THEN replacement.event_id
            WHEN s.status IN ('failed','cancelled','interrupted')
            THEN 'subagent:' || s.subagent_id || ':' || s.completed_at END AS stopped,
          CASE WHEN s.status='completed'
            THEN 'subagent:' || s.subagent_id || ':' || s.completed_at END AS completed,
          CASE WHEN r.status='succeeded' AND op.effect_state='succeeded' AND a.task_id=t.task_id
            AND sg.grant_id IS NOT NULL AND a.receipt_ref=r.evidence_ref
            THEN r.evidence_ref END AS success,
          CASE WHEN json_extract(saved.payload_json,'$.reason')!='host_abandonment'
            THEN saved.event_id END AS previous
        FROM core_gate g JOIN core_objective o USING(objective_id)
        JOIN core_task t ON t.task_id=substr(g.gate_id,7) AND g.gate_id='setup:' || t.task_id AND t.role!='main'
        LEFT JOIN core_event replacement ON replacement.event_id='replace:' || t.task_id
          AND replacement.objective_id=g.objective_id AND replacement.event_type='task.replaced'
        JOIN core_work_item w ON w.work_item_id=t.work_item_id AND w.objective_id=g.objective_id
        JOIN core_setup_run r ON r.work_item_id=w.work_item_id AND r.required=1
        JOIN core_operation op ON op.logical_operation_id=r.logical_operation_id
          AND op.work_item_id=w.work_item_id AND op.operation_kind='worktree_setup'
        JOIN core_attempt a ON a.logical_operation_id=op.logical_operation_id
          AND a.attempt_ordinal=op.transient_retries_used AND (a.task_id=t.task_id OR replacement.event_id IS NOT NULL)
        LEFT JOIN core_grant sg ON sg.grant_id=r.setup_grant_id
          AND sg.objective_id=g.objective_id AND sg.scope_type='setup'
          AND sg.scope_id=t.task_id AND sg.grant_kind='setup'
          AND sg.binding_digest=r.closure_sha256
          AND sg.capability_snapshot_ref=t.permission_snapshot_ref
        LEFT JOIN orchestration_v2_projection_subagents s ON s.subagent_id=t.execution_profile_ref
          AND s.thread_id=t.parent_task_id AND s.child_thread_id=t.task_id AND s.origin='app_owned'
        LEFT JOIN core_event saved ON saved.event_id=g.resolution_evidence_ref
          AND saved.event_type='setup.disposed' AND saved.objective_id=g.objective_id
        WHERE g.objective_id=${owner}
          AND (${scope?.thread ?? null} IS NULL OR t.task_id=${scope?.thread ?? null})
          AND g.kind='human_approval' AND g.authority_ref='setup-approver'
          AND (g.status='pending' OR (g.status='stale' AND saved.event_id IS NOT NULL))
          AND op.effect_state IN ('failed_no_effect','succeeded') AND op.evidence_adapter_id='setup'`;
      for (const candidate of candidates) {
        const {
          gate_id: gate,
          objective_id: objective,
          current_revision_id: revision,
          task_id: thread,
          binding,
        } = candidate;
        const stopped = scope?.stopEvidence ?? candidate.stopped;
        const skipped = candidate.status === "skipped_unapproved";
        const host =
          (skipped || candidate.status === "failed") && candidate.completed
            ? dispositions.find(
                (entry) =>
                  !entry.uncertain &&
                  entry.objective === objective &&
                  entry.revision === revision &&
                  entry.thread === thread &&
                  entry.binding === binding &&
                  entry.issuer.trim() &&
                  Date.parse(entry.expires) > time,
              )
            : undefined;
        const abandonment =
          skipped || candidate.status === "failed" || stopped?.startsWith("replace:")
            ? stopped
            : null;
        const evidence = candidate.success ?? abandonment ?? (host ? candidate.completed : null);
        const reason = candidate.success
          ? "approved_setup"
          : abandonment
            ? "app_abandonment"
            : "host_abandonment";
        if (!candidate.previous && !evidence) continue;
        const receipt =
          candidate.previous ??
          `setup-disposition:${digest([gate, revision, reason, evidence, host])}`;
        if (!candidate.previous)
          yield* db.event(objective, receipt, "setup.disposed", {
            gate,
            revision,
            thread,
            binding,
            reason,
            evidence,
            issuer: reason === "host_abandonment" ? host?.issuer : null,
          });
        // Setup is bound to the task's checked-out closure, not to the parent's checkpoint.
        // Rebase only this gate (including legacy rows that used the objective ID as a revision).
        yield* sql`UPDATE core_gate SET revision_id=${revision},status='pending'
          WHERE gate_id=${gate} AND status IN ('pending','stale')`;
        if (!(yield* db.resolve("setup-approver", gate, revision, receipt)).length)
          return yield* denied("STALE_REVISION");
      }
    });
    const retireExpired = Effect.fn("Core.retireExpired")(function* (
      task: string,
      evidence: string | null,
    ) {
      const [slot] = yield* sql<{
        objective_id: string;
      }>`UPDATE core_work_item SET state='cancelled'
        WHERE active_task_id=${task} AND state='blocked'
        AND group_id IN (SELECT group_id FROM core_group WHERE state='blocked')
        RETURNING objective_id`;
      if (!slot) return;
      // Disposition only: the lease stays fenced, and the late result never completes the group.
      yield* sql`UPDATE core_task SET state='cancelled' WHERE task_id=${task}`;
      yield* sql`UPDATE core_outbox SET state='dead',receipt_ref=${evidence}
        WHERE action_key=${`launch:${task}`} AND state IN ('pending','in_flight','uncertain')`;
      yield* db.event(slot.objective_id, `deadline-disposition:${task}`, "task.expired", {
        task,
        evidence,
      });
    });
    const expire = (at: string, owner: string | null = null) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const groups = yield* sql<{
            group_id: string;
            objective_id: string;
          }>`UPDATE core_group SET state='blocked'
        WHERE state IN ('reserved','running') AND deadline_at<=${at}
        AND (${owner} IS NULL OR objective_id=${owner}) RETURNING group_id,objective_id`;
          for (const group of groups) {
            yield* sql`UPDATE core_work_item SET state='blocked',lease_epoch=lease_epoch+1
          WHERE group_id=${group.group_id} AND state NOT IN ('completed','cancelled','failed','blocked')`;
            yield* sql`UPDATE core_outbox SET state=CASE state WHEN 'pending' THEN 'dead' ELSE 'uncertain' END
          WHERE action_key IN (SELECT 'launch:' || active_task_id FROM core_work_item WHERE group_id=${group.group_id})
          AND state IN ('pending','in_flight')`;
            const bundle =
              yield* sql`SELECT child_key,state FROM core_work_item WHERE group_id=${group.group_id} ORDER BY child_key`;
            yield* db.event(
              group.objective_id,
              `deadline:${group.group_id}`,
              "group.blocked",
              bundle,
            );
            yield* sql`UPDATE core_group SET final_bundle_ref=${encode(bundle)} WHERE group_id=${group.group_id}`;
          }
          // A claim never sent is safe to retire, including reservations expired by older servers.
          const unsent = yield* sql<{ task_id: string }>`SELECT t.task_id FROM core_group g
            JOIN core_work_item w USING(group_id) JOIN core_task t ON t.task_id=w.active_task_id
            JOIN core_outbox o ON o.action_key='launch:' || t.task_id
            WHERE g.state='blocked' AND w.state='blocked' AND t.state='reserved'
            AND o.state IN ('pending','dead') AND o.delivery_attempts=0
            AND (${owner} IS NULL OR g.objective_id=${owner})`;
          for (const { task_id } of unsent) yield* retireExpired(task_id, null);
          // Older projections could record the stop without retiring the fenced Core slot.
          const stopped = yield* sql<{ task_id: string; node: string; completed_at: string }>`SELECT
            t.task_id,s.subagent_id AS node,s.completed_at FROM core_group g
            JOIN core_work_item w USING(group_id) JOIN core_task t ON t.task_id=w.active_task_id
            JOIN orchestration_v2_projection_subagents s ON s.subagent_id=t.execution_profile_ref
              AND s.thread_id=t.parent_task_id AND s.child_thread_id=t.task_id
            WHERE g.state='blocked' AND w.state='blocked' AND s.origin='app_owned'
            AND s.completed_at IS NOT NULL AND s.status IN ('completed','failed','cancelled','interrupted')
            AND (${owner} IS NULL OR g.objective_id=${owner})`;
          for (const { task_id, node, completed_at } of stopped)
            yield* retireExpired(task_id, `subagent:${node}:${completed_at}`);
          if (owner !== null) yield* reconcileSetup(owner);
          return groups;
        }),
      );
    this.expire = expire;
    this.launch = (parent: string, child: Child) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const current = yield* db.task(child.id);
          if (
            !current ||
            current.capability_snapshot_ref !== child.capability ||
            current.permission_snapshot_ref !== child.permissions ||
            current.model_route !== child.route
          )
            return yield* denied("STALE_CAPABILITY");
          yield* db.authorize(current.objective_id, parent, child);
          const claimed =
            yield* sql`UPDATE core_outbox SET state='in_flight',delivery_attempts=delivery_attempts+1
              WHERE action_key=${`launch:${child.id}`} AND state='pending' AND payload_json=${encode(child)}
              AND EXISTS(SELECT 1 FROM core_work_item w JOIN core_group g USING(group_id)
                WHERE w.active_task_id=${child.id} AND g.state IN ('reserved','running') AND g.deadline_at>${yield* now})
              RETURNING action_key`;
          if (!claimed.length) return yield* denied("RECONCILIATION_REQUIRED");
          yield* sql`UPDATE core_task SET state='launching' WHERE task_id=${child.id}`;
        }),
      );
    // Successors drain committed results. A final wake key closes initial planning,
    // not delivery of a group that finished while another wake owned the cohort.
    this.heldSuccessors = Effect.fn("Core.heldSuccessors")(function* (children: readonly string[]) {
      const held = yield* sql<{ task_id: string }>`
        SELECT t.task_id FROM core_task t
        JOIN core_work_item w ON w.work_item_id=t.work_item_id
        JOIN core_group g ON g.group_id=w.group_id
        WHERE t.task_id IN ${sql.in(children)} AND g.wake_policy='group_all'
          AND (w.active_task_id IS NOT t.task_id OR g.state NOT IN ('completed','failed'))`;
      return new Set(held.map((row) => row.task_id));
    });
    this.delivery = Effect.fn("Core.delivery")(function* (node: string, status: string) {
      const slots = yield* sql<{
        node: string;
        state: string;
        wake: string | null;
        expired: number;
        wake_policy: string;
      }>`SELECT t.execution_profile_ref AS node,w.state,g.final_wake_key AS wake,g.wake_policy,
        (g.state='blocked' OR (g.state IN ('reserved','running') AND g.deadline_at<=${yield* now})) AS expired
        FROM core_task source
        JOIN core_work_item origin ON origin.work_item_id=source.work_item_id JOIN core_group g ON g.group_id=origin.group_id
        JOIN core_work_item w ON w.group_id=g.group_id JOIN core_task t ON t.task_id=w.active_task_id
        JOIN core_outbox launch ON launch.action_key='launch:' || t.task_id
        WHERE source.execution_profile_ref=${node} AND source.role!='main'
          AND (g.state='blocked' OR launch.state!='dead')
          AND (g.wake_policy='group_all' OR t.task_id=source.task_id) ORDER BY w.child_key`;
      if (slots[0]?.expired) return [];
      if (slots[0]?.wake_policy !== "group_all") return [node];
      if (
        slots[0]?.wake ||
        !slots.some((s) => s.node === node) ||
        !terminal.includes(status) ||
        slots.some((s) =>
          s.node !== node
            ? !terminal.includes(s.state)
            : ["verifying", "replacing"].includes(s.state),
        )
      )
        return [];
      return slots.map((s) => s.node);
    });
    this.prepareSettlement = Effect.fn("Core.prepareSettlement")(function* (
      id: string,
      thread: string,
    ) {
      const { owner } = yield* context(thread);
      const [row] = yield* sql<{
        current_revision_id: string;
      }>`SELECT current_revision_id FROM core_objective WHERE objective_id=${owner}`;
      if (!row) return;
      yield* expire(yield* now, owner);
      const { gates, operations, work } = yield* db.blockers(owner);
      if (gates.some((g) => g.gate_id === `review:${owner}`)) {
        yield* pack.settleReview(owner, row.current_revision_id, (revision, result) =>
          verify(
            owner,
            `review-check:${digest([owner, revision, result])}`,
            revision,
            result.evidence,
            result.exitCode,
            result.check,
          ),
        );
      }
      const pending =
        yield* sql`SELECT gate_id,objective_id,revision_id,kind,authority_ref,status,version,NULL AS resolution_evidence FROM core_gate WHERE objective_id=${owner} AND status!='satisfied'`;
      const hook = yield* evaluate("before_thread_settle", id, thread, {
        thread: {
          thread_id: thread,
          objective_id: owner,
          revision_id: row.current_revision_id,
          pending_gates: pending,
          uncertain_operation_refs: operations.map((r) => r.logical_operation_id),
          active_work_item_refs: work.map((r) => r.work_item_id),
        },
      });
      yield* sql.withTransaction(hook.audit);
      if (pending.length || operations.length || work.length) return yield* denied("PENDING_GATE");
      if (hook.result.decision !== "allow") return yield* denied(hook.result.code);
    });
    const checkpoint = (
      thread: string,
      run: string,
      revision: string,
      reason: string,
      files: unknown,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const owner = yield* db.root(thread, revision, thread);
          const key = `checkpoint:${run}`;
          if (
            (yield* sql`SELECT 1 FROM core_checkpoint WHERE checkpoint_id=${key} AND state='committed'`)
              .length
          )
            return;
          const task = yield* db.task(thread);
          if (!task) return yield* denied("STALE_OWNER");
          const checks = yield* sql<{
            check_result_id: string;
          }>`SELECT check_result_id FROM core_check_result WHERE objective_id=${owner} AND revision_id=${revision}`;
          const operations = yield* sql<{
            logical_operation_id: string;
          }>`SELECT logical_operation_id FROM core_operation WHERE objective_id=${owner}`;
          const artifacts = yield* sql<{
            artifact_id: string;
          }>`SELECT artifact_id FROM core_artifact WHERE producer_task_id=${thread} AND complete=1`;
          const blockers = yield* db.blockers(owner);
          const manifest = `manifest:${run}`;
          yield* db.event(owner, manifest, "checkpoint.manifest", { revision, files });
          yield* db.event(owner, key, "checkpoint.committed", {
            schema_version: policy,
            checkpoint_id: key,
            objective_id: owner,
            work_item_id: task.work_item_id,
            task_id: thread,
            session_id: run,
            session_generation: task.session_generation,
            created_at_unix_ms: yield* Clock.currentTimeMillis,
            semantic: {
              decisions: [reason],
              constraints: blockers.operations.map((op) => `Reconcile ${op.logical_operation_id}`),
              artifact_refs: artifacts.map((a) => a.artifact_id),
              completed_check_refs: checks.map((c) => c.check_result_id),
              next_action: "Resume in a fresh session after reconciling outstanding effects",
              open_questions: [],
            },
            workspace_manifest_ref: manifest,
            revision_id: revision,
            operation_refs: operations.map((o) => o.logical_operation_id),
            gate_refs: blockers.gates.map((g) => g.gate_id),
            grant_refs: task.effort_grant_id ? [task.effort_grant_id] : [],
            review_cycle_id: null,
            persistent_run_id: task.persistent_run_id,
            absolute_authorization_expiry_unix_ms: task.authorization_expiry
              ? Date.parse(task.authorization_expiry)
              : null,
            remaining_budget_usd_micros: null,
            policy_version: policy,
            capability_snapshot_ref: task.capability_snapshot_ref,
          });
          yield* sql`INSERT INTO core_checkpoint(checkpoint_id,task_id,session_generation,revision_id,manifest_ref,semantic_ref,state,persistent_run_id,absolute_authorization_expiry,policy_version,created_at)
        SELECT ${key},task_id,session_generation,${revision},${manifest},${key},'committed',persistent_run_id,authorization_expiry,policy_version,${yield* now} FROM core_task WHERE task_id=${thread}
        ON CONFLICT(checkpoint_id) DO UPDATE SET revision_id=excluded.revision_id,state='committed',created_at=excluded.created_at WHERE core_checkpoint.state='preparing'`;
          yield* sql`UPDATE core_task SET session_generation=session_generation+1,state='checkpointed' WHERE task_id=${thread}`;
        }),
      );
    this.checkpoint = checkpoint;
    this.project = Effect.fn("Core.project")(function* (
      e: OrchestrationV2DomainEvent,
      unchangedSnapshot = false,
    ) {
      if (e.type === "thread.settled") {
        const { owner } = yield* context(e.threadId);
        const blockers = yield* db.blockers(owner);
        if (Object.values(blockers).some((rows) => rows.length))
          return yield* denied("PENDING_GATE");
      }
      if (
        (e.type === "run.created" || e.type === "thread.settled") &&
        (yield* sql`SELECT 1 FROM core_checkpoint WHERE task_id=${e.threadId} AND state='preparing'`)
          .length
      )
        return yield* denied("CHECKPOINT_REQUIRED");
      if (
        e.type === "run.created" &&
        !e.payload.freshContext &&
        (yield* sql`SELECT 1 FROM core_task WHERE task_id=${e.threadId} AND state='checkpointed'`)
          .length
      )
        return yield* denied("FRESH_SESSION_REQUIRED");
      if (e.type === "thread.created" && e.payload.lineage.relationshipToParent === "subagent") {
        yield* sql`UPDATE core_task SET state='running' WHERE task_id=${e.threadId} AND state='launching'`;
        yield* sql`UPDATE core_work_item SET state='running' WHERE active_task_id=${e.threadId} AND state='reserved'`;
        yield* sql`UPDATE core_outbox SET state='acknowledged',receipt_ref=${e.id} WHERE action_key=${`launch:${e.threadId}`} AND state IN ('in_flight','uncertain')`;
      }
      if (e.type === "run.created" && e.payload.freshContext)
        yield* sql`UPDATE core_task SET state='running' WHERE task_id=${e.threadId} AND state='checkpointed'`;
      if (
        e.type === "subagent.updated" &&
        e.payload.origin === "app_owned" &&
        e.payload.completedAt != null &&
        e.payload.childThreadId != null &&
        ["completed", "failed", "cancelled", "interrupted"].includes(e.payload.status)
      ) {
        const [group] = yield* sql<{
          objective_id: string;
          state: string;
          deadline_at: string;
        }>`SELECT
          g.objective_id,g.state,g.deadline_at FROM core_task t JOIN core_work_item w ON w.active_task_id=t.task_id
          JOIN core_group g USING(group_id) WHERE t.task_id=${e.payload.childThreadId}
          AND t.parent_task_id=${e.threadId} AND t.execution_profile_ref=${e.payload.id}`;
        if (!group || e.payload.threadId !== e.threadId) return;
        if (e.payload.status !== "completed")
          yield* reconcileSetup(group.objective_id, {
            thread: e.payload.childThreadId,
            stopEvidence: e.id,
          });
        const at = yield* now;
        const expired =
          group.state === "blocked" ||
          (["reserved", "running"].includes(group.state) && group.deadline_at <= at);
        if (expired) {
          if (group.state !== "blocked") yield* expire(at, group.objective_id);
          yield* retireExpired(e.payload.childThreadId, e.id);
          return;
        }
        if (yield* pack.terminal(e.payload.childThreadId, e.id, e.payload.status, e.payload.result))
          return;
        const state =
          e.payload.status === "completed"
            ? "completed"
            : e.payload.status === "failed"
              ? "failed"
              : "cancelled";
        const [slot] = yield* sql<{
          group_id: string;
        }>`UPDATE core_work_item SET state=${state} WHERE active_task_id=${e.payload.childThreadId} AND state IN ('running','reserved') RETURNING group_id`;
        if (slot) {
          yield* sql`UPDATE core_task SET state=${state} WHERE task_id=${e.payload.childThreadId}`;
          const bundle =
            yield* sql`SELECT w.child_key,w.state,t.execution_profile_ref,t.replaces_task_id FROM core_work_item w JOIN core_task t ON w.active_task_id=t.task_id WHERE group_id=${slot.group_id} ORDER BY child_key`;
          yield* sql`UPDATE core_group SET state='completed',final_wake_key=${`wake:${slot.group_id}`},final_bundle_ref=${encode(bundle)} WHERE group_id=${slot.group_id} AND final_wake_key IS NULL AND NOT EXISTS(SELECT 1 FROM core_work_item WHERE group_id=${slot.group_id} AND state NOT IN ('completed','cancelled','failed','blocked'))`;
        }
      }
      if (
        (e.type === "provider-turn.updated" &&
          (e.payload.tokenUsage || e.payload.turnTokenUsage)) ||
        (e.type === "subagent.updated" && e.payload.origin === "provider_native" && e.payload.usage)
      ) {
        const task = yield* db.task(e.threadId);
        // These are cumulative snapshots, not separately billable requests.
        if (task)
          yield* db.event(task.objective_id, `aggregate:${e.id}`, "usage.aggregate", {
            source: e.type,
            task: e.threadId,
            aggregate: true,
            ...(e.type === "provider-turn.updated"
              ? {
                  agent: e.payload.nodeId,
                  request: e.payload.nativeTurnRef ?? e.payload.id,
                  session: e.payload.providerThreadId,
                  usage: e.payload.turnTokenUsage ?? e.payload.tokenUsage,
                }
              : {
                  agent: e.payload.id,
                  request: e.payload.nativeTaskRef ?? e.payload.id,
                  session: e.payload.providerThreadId,
                  usage: e.payload.usage,
                }),
          });
      }
      if (
        e.type === "turn-item.updated" &&
        e.payload.type === "error" &&
        e.payload.runId &&
        checkpointRequired(e.payload.failure.message)
      ) {
        const run = e.payload.runId;
        const owner = yield* db.root(e.threadId, run, e.providerInstanceId ?? e.threadId);
        if (
          yield* db.event(owner, `boundary:${run}`, "checkpoint.required", {
            run,
            thread: e.threadId,
          })
        )
          yield* sql`INSERT INTO core_checkpoint(checkpoint_id,task_id,session_generation,revision_id,manifest_ref,semantic_ref,state,persistent_run_id,absolute_authorization_expiry,policy_version,created_at)
            SELECT ${`checkpoint:${run}`},task_id,session_generation,${run},${`manifest:${run}`},${`checkpoint:${run}`},'preparing',persistent_run_id,authorization_expiry,policy_version,${yield* now} FROM core_task WHERE task_id=${e.threadId}`;
      }
      if (e.type === "checkpoint.captured" && e.payload.status === "ready" && e.payload.runId) {
        const run = e.payload.runId;
        if ((yield* sql`SELECT 1 FROM core_event WHERE event_id=${`boundary:${run}`}`).length)
          yield* checkpoint(e.threadId, run, e.payload.ref, "CHECKPOINT_REQUIRED", e.payload.files);
        if (!unchangedSnapshot) {
          const owner = yield* context(e.threadId);
          if (owner.role === "main") yield* db.advance(owner.owner, e.payload.ref);
        }
      }
    });
    const verify = Effect.fn("Core.verify")(function* (
      thread: string,
      id: string,
      revision: string,
      evidence: string,
      exitCode: number,
      checkId = id,
      change?: ReviewScope,
    ) {
      const verification = {
        check_id: checkId,
        revision_id: revision,
        check_version: policy,
        environment_ref: thread,
        outcome: {
          status: exitCode === 0 ? "passed" : "failed",
          evidence: { first: evidence, rest: [] },
        },
      };
      const hook = yield* evaluate("on_verification_result", id, thread, { verification });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* hook.audit;
          yield* sql`INSERT INTO core_check_result(check_result_id,objective_id,check_id,check_version,revision_id,environment_sha256,command_sha256,status,exit_code,evidence_ref)
          VALUES(${id},${hook.owner},${checkId},${policy},${revision},${digest(thread)},${digest(checkId)},${verification.outcome.status},${exitCode},${evidence}) ON CONFLICT DO NOTHING`;
          if (change) yield* pack.risk(hook.owner, revision, evidence, change);
          if (hook.result.decision === "follow_up" && Array.isArray(hook.result.result)) {
            for (const action of hook.result.result) {
              if (typeof action.action_key !== "string" || !action.action_key.trim())
                return yield* denied("INVALID_ACTION");
              yield* db.intent(
                hook.callId,
                `proposal:${action.action_key}`,
                "policy.proposal",
                action,
              );
            }
          }
        }),
      );
      if (hook.result.decision !== "follow_up") return yield* denied(hook.result.code);
    });
    this.verify = verify;
    this.observe = Effect.fn("Core.observe")(function* (
      events: readonly OrchestrationV2StoredEvent[],
    ) {
      for (const { event: e } of events) {
        if (
          e.type !== "run.updated" ||
          !e.payload.completedAt ||
          !["completed", "cancelled", "failed", "interrupted"].includes(e.payload.status)
        )
          continue;
        const task = yield* db.task(e.threadId);
        if (!task) continue;
        const turn = {
          schema_version: policy,
          task_id: e.threadId,
          work_item_id: task.work_item_id,
          status: e.payload.status === "interrupted" ? "cancelled" : e.payload.status,
          summary: e.payload.id,
          revision_id: null,
          changed_paths: [],
          artifact_refs: [],
          evidence_refs: [e.payload.id],
          checks: [],
          blockers: [],
          next_action: null,
        };
        const hook = yield* evaluate("on_turn_completed", e.payload.id, e.threadId, { turn });
        yield* sql.withTransaction(hook.audit);
      }
    });
    const setup = Effect.fn("Core.setup")(function* (thread: string, binding: string) {
      const task = yield* db.task(thread);
      if (!task) return undefined;
      const time = yield* now;
      const [grant] = yield* sql<{
        grant_id: string;
      }>`SELECT grant_id FROM core_grant WHERE objective_id=${task.objective_id} AND scope_type='setup' AND scope_id=${thread} AND grant_kind='setup' AND binding_digest=${binding} AND capability_snapshot_ref=${task.permission_snapshot_ref} AND approved_at<=${time} AND expires_at>${time} AND revoked_at IS NULL`;
      return grant?.grant_id;
    });
    this.setup = setup;
    this.recordSetup = (
      thread: string,
      binding: string,
      grant: string | null,
      status: "running" | "skipped_unapproved",
      command?: string,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const task = yield* db.task(thread);
          if (!task) return yield* denied("STALE_OWNER");
          if (status === "running" && (!grant || (yield* setup(thread, binding)) !== grant))
            return yield* denied("AUTHORIZATION_REQUIRED");
          const attempt = yield* db.start(thread, task.lease_epoch, "worktree_setup", { binding });
          yield* db.event(
            task.objective_id,
            `setup:${attempt.key}:${attempt.ordinal}`,
            "setup.requested",
            { thread, binding, command, grant, status },
          );
          yield* sql`INSERT INTO core_setup_run(setup_run_id,work_item_id,logical_operation_id,setup_grant_id,closure_sha256,required,status)
          VALUES(${attempt.key},${task.work_item_id},${attempt.key},${grant},${binding},1,${status})
          ON CONFLICT(setup_run_id) DO UPDATE SET setup_grant_id=excluded.setup_grant_id,status=excluded.status WHERE core_setup_run.status='skipped_unapproved'`;
          if (status === "skipped_unapproved") {
            yield* db.finish(attempt, {
              adapter: "setup",
              kind: "verified_no_effect",
              ref: binding,
            });
            yield* requireSetupApproval(thread, task.objective_id);
          }
          return attempt;
        }),
      );
    this.logSetup = (owner: string, attempt: Attempt, offset: number, chunk: string) =>
      sql.withTransaction(
        db.event(owner, `setup-log:${attempt.key}:${attempt.ordinal}:${offset}`, "setup.output", {
          operation: attempt.key,
          offset,
          chunk,
        }),
      );
    this.finishSetup = Effect.fn("Core.finishSetup")(function* (
      thread: string,
      binding: string,
      attempt: Attempt,
      exit: number | null,
      evidence: string,
      skipped = false,
    ) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const task = yield* db.task(thread);
          if (!task) return yield* denied("STALE_OWNER");
          if (thread !== attempt.taskId || attempt.hash !== digest({ binding }))
            return yield* denied("INVALID_RECEIPT");
          const [run] = yield* sql`SELECT 1 FROM core_setup_run
            WHERE setup_run_id=${attempt.key} AND work_item_id=${task.work_item_id}
            AND closure_sha256=${binding} AND status='running'`;
          if (!run) return yield* denied("STALE_ATTEMPT");
          const status = skipped
            ? "skipped_unapproved"
            : exit === 0
              ? "succeeded"
              : exit === null
                ? "uncertain"
                : "failed";
          const receipt = `setup-result:${attempt.key}:${attempt.ordinal}`;
          yield* db.event(task.objective_id, receipt, "setup.finished", {
            operation: attempt.key,
            thread,
            status,
            exit,
            evidence,
            log: `setup-log:${attempt.key}:${attempt.ordinal}:`,
          });
          yield* db.finish(
            attempt,
            skipped
              ? { adapter: "setup", kind: "verified_no_effect", ref: receipt }
              : exit === null
                ? null
                : { adapter: "setup", kind: "confirmed_receipt", ref: receipt },
          );
          yield* sql`UPDATE core_setup_run SET status=${status},evidence_ref=${receipt} WHERE setup_run_id=${attempt.key}`;
          if (skipped) yield* requireSetupApproval(thread, task.objective_id);
          if (status === "succeeded") yield* reconcileSetup(task.objective_id);
          if (status === "uncertain") yield* reconcileSetup(task.objective_id, { thread });
        }),
      );
      if (!skipped && exit !== null)
        yield* verify(thread, `setup:${attempt.key}`, binding, evidence, exit);
    });
  }
}
