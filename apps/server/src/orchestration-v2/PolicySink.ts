import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { CanicodeNativeClient } from "../native/CanicodeNativeClient.ts";
import { denied, digest, encode, now, type Child, type ledger } from "./CoreLedger.ts";

const planSchema = Schema.Struct({
  driver: Schema.String,
  route: Schema.String,
  model: Schema.String,
  inspection: Schema.Boolean,
  prediction: Schema.Unknown,
});
const decodeFacts = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePrediction = Schema.decodeUnknownEffect(
  Schema.Struct({ plan: planSchema, snapshot: Schema.String }),
);
const decodeRestored = Schema.decodeUnknownEffect(Schema.Struct({ restored: Schema.String }));
const routeSchema = Schema.Struct({
  maxActiveLeaves: Schema.optionalKey(Schema.Int),
  plan: Schema.optional(planSchema),
  prompt: Schema.optional(Schema.String),
  deny: Schema.optional(Schema.String),
});
const riskScope = Schema.Struct({
  revision: TrimmedNonEmptyString,
  base: TrimmedNonEmptyString,
  behavior: Schema.NonEmptyArray(TrimmedNonEmptyString),
  rationale: TrimmedNonEmptyString,
  checks: Schema.NonEmptyArray(TrimmedNonEmptyString),
  requirements: Schema.NonEmptyArray(TrimmedNonEmptyString),
  interfaces: Schema.NonEmptyArray(TrimmedNonEmptyString),
  evidence: TrimmedNonEmptyString,
});
const assessment = Schema.Struct({ objective: TrimmedNonEmptyString, scope: riskScope });
const verification = Schema.Struct({
  check: TrimmedNonEmptyString,
  exitCode: Schema.Int,
  evidence: TrimmedNonEmptyString,
});
const hostAssessment = Schema.Struct({
  ...assessment.fields,
  verification: Schema.optionalKey(Schema.Array(verification)),
  reconciliation: Schema.optionalKey(
    Schema.Struct({
      reviewer: TrimmedNonEmptyString,
      issuer: TrimmedNonEmptyString,
      evidence: TrimmedNonEmptyString,
      report: Schema.Unknown,
    }),
  ),
  postFix: Schema.optionalKey(
    Schema.Struct({
      reviewer: TrimmedNonEmptyString,
      revision: TrimmedNonEmptyString,
      defects: Schema.Array(TrimmedNonEmptyString),
      verification: Schema.Array(verification),
    }),
  ),
});
const decodeAssessments = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(hostAssessment)));
const reportSchema = Schema.Struct({
  cycle: TrimmedNonEmptyString,
  revision: TrimmedNonEmptyString,
  complete: Schema.Literal(true),
  limits: TrimmedNonEmptyString,
  findings: Schema.Array(
    Schema.Struct({
      revision: TrimmedNonEmptyString,
      location: TrimmedNonEmptyString,
      requirement: TrimmedNonEmptyString,
      consequence: TrimmedNonEmptyString,
      proof: Schema.Literals(["executed", "static_counterexample", "advisory"]),
      evidence: TrimmedNonEmptyString,
    }),
  ),
});
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(reportSchema), {
  onExcessProperty: "error",
});
const decodeReconciliation = Schema.decodeUnknownOption(reportSchema, {
  onExcessProperty: "error",
});

function matchesReview(report: typeof reportSchema.Type, cycle: string, revision: string) {
  return (
    report.cycle === cycle &&
    report.revision === revision &&
    report.findings.every((finding) => finding.revision === revision)
  );
}

// Only the operator's file can supply verification receipts. Neither the delegation
// request nor a reviewer report can attest that a check ran.
const readAssessment = Effect.fn("Policy.readAssessment")(function* (
  owner: string,
  revision: string,
  fs?: FileSystem.FileSystem,
) {
  const path = (yield* HostProcess.Environment).CANICODE_REVIEW_ASSESSMENTS_FILE;
  if (!fs || !path) return yield* denied("REVIEW_ASSESSMENT_REQUIRED");
  const info = yield* fs.stat(path).pipe(Effect.catch(() => denied("INVALID_REVIEW_ASSESSMENTS")));
  if (info.type !== "File" || info.size > 524288n)
    return yield* denied("INVALID_REVIEW_ASSESSMENTS");
  const entries = yield* fs.readFileString(path).pipe(
    Effect.flatMap(decodeAssessments),
    Effect.catch(() => denied("INVALID_REVIEW_ASSESSMENTS")),
  );
  const matches = entries.filter(
    (entry) => entry.objective === owner && entry.scope.revision === revision,
  );
  const [entry] = matches;
  if (!entry || matches.length !== 1) return yield* denied("REVIEW_ASSESSMENT_REQUIRED");
  return entry;
});

export const Admission = Schema.Struct({
  pack: Schema.String,
  version: Schema.String,
  snapshot: Schema.String,
  input: Schema.Unknown,
  plan: planSchema,
  // Previously acknowledged launches predate the limit and can still be replayed.
  maxActiveLeaves: Schema.optionalKey(Schema.Int),
  assessment: Schema.optionalKey(assessment),
});
export type Admission = typeof Admission.Type;
const isReviewerInput = Schema.is(
  Schema.Struct({
    role: Schema.Literal("reviewer"),
    isolated_read_only: Schema.Literal(true),
    effort: Schema.String,
  }),
);
const stateSchema = Schema.Struct({
  spec: Schema.Struct({
    name: Schema.String,
    unit: Schema.String,
    direction: Schema.String,
    command: Schema.String,
    behavior_command: Schema.String,
    checks: Schema.Array(Schema.String),
    scope: Schema.String,
    environment: Schema.String,
    revision: Schema.String,
    baseline: Schema.Number,
    target: Schema.Number,
    warmup: Schema.Number,
    repetitions: Schema.Number,
    tolerance: Schema.Number,
    max_iterations: Schema.Number,
    patience: Schema.Number,
    per_iteration: Schema.Number,
    budget: Schema.Number,
    checkpoint: Schema.String,
    baseline_evidence: Schema.String,
  }),
  best: Schema.Number,
  gap: Schema.Number,
  checkpoint: Schema.String,
  iteration: Schema.Number,
  plateau: Schema.Number,
  remaining: Schema.Number,
  status: Schema.String,
  outcome: Schema.NullOr(Schema.String),
  measured: Schema.NullOr(Schema.Number),
  rollback: Schema.NullOr(Schema.String),
  evidence: Schema.String,
});
type State = typeof stateSchema.Type;
const recordSchema = Schema.Struct({
  action: Schema.optional(Schema.String),
  deny: Schema.optional(Schema.String),
});
const deltaSchema = Schema.Struct({
  cycle: Schema.String,
  failed: Schema.Array(Schema.String),
  regression: Schema.NullOr(Schema.Number),
});
const assessmentSchema = Schema.Struct({
  material: Schema.Boolean,
  blocking: Schema.Array(Schema.Unknown),
  checks: Schema.Array(Schema.String),
  label: Schema.String,
});
export type ReviewScope = Omit<typeof riskScope.Type, "revision" | "evidence">;

// Only EventSink constructs this projection. Facts and stop receipts are host inputs, not MCP fields.
export function policySink(
  sql: SqlClient.SqlClient,
  db: ReturnType<typeof ledger>,
  native?: CanicodeNativeClient["Service"],
) {
  const evaluate = Effect.fn("Policy.evaluate")(function* (
    operation: string,
    input: unknown,
    state?: unknown,
  ) {
    if (!native) return yield* denied("POLICY_UNAVAILABLE");
    return yield* native.evaluatePolicy({ operation, input, state });
  });
  const facts = Effect.fn("Policy.facts")(function* (key: string) {
    const [row] = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM core_event WHERE event_id=${key}`;
    return row ? yield* decodeFacts(row.payload_json) : undefined;
  });
  const plan = Effect.fn("Policy.plan")(function* (
    id: string,
    model: string | undefined,
    role: Child["role"],
    effort: string,
    grant: boolean,
    isolated: boolean,
    parent: string,
    fs?: FileSystem.FileSystem,
  ) {
    if ((yield* HostProcess.Environment).CANICODE_POLICY_PACK === undefined) return;
    const forecast = yield* facts(`forecast:${id}`);
    const input = {
      model,
      role,
      effort,
      mode: "standard",
      grant,
      isolated_read_only: isolated,
      forecast,
    };
    const { pack, version, snapshot, result } = yield* evaluate("route", input);
    const route = yield* Schema.decodeUnknownEffect(routeSchema)(result);
    if (route.deny || !route.plan || !route.prompt)
      return yield* denied(route.deny ?? "INVALID_POLICY");
    const { maxActiveLeaves } = route;
    if (maxActiveLeaves === undefined || maxActiveLeaves < 1)
      return yield* denied("INVALID_POLICY");
    const admission = { pack, version, snapshot, input, plan: route.plan, maxActiveLeaves };
    if (role === "reviewer") {
      // The authenticated main can request review before its first usage receipt or reservation.
      yield* sql.withTransaction(db.root(parent, parent, parent));
      const owner = yield* db.task(parent);
      if (owner?.role !== "main") return yield* denied("DELEGATION_DENIED");
      const saved = yield* facts(`risk:${owner.objective_id}`);
      let scope: typeof riskScope.Type;
      if (saved !== undefined) {
        scope = yield* Schema.decodeUnknownEffect(riskScope)(saved);
      } else {
        const [objective] = yield* sql<{ current_revision_id: string }>`
          SELECT current_revision_id FROM core_objective WHERE objective_id=${owner.objective_id}`;
        if (!objective) return yield* denied("STALE_OWNER");
        scope = (yield* readAssessment(owner.objective_id, objective.current_revision_id, fs))
          .scope;
      }
      return {
        admission: { ...admission, assessment: { objective: owner.objective_id, scope } },
        prompt: `${route.prompt}\n\n${encode({ cycle: `review:${owner.objective_id}`, ...scope })}\nReturn only JSON with cycle, revision, complete (boolean), limits (include a concise summary), and findings (array). Each finding needs revision, location, requirement, consequence, proof (executed, static_counterexample or advisory), and evidence. Set complete to false if unable to finish.`,
      };
    }
    return { admission, prompt: route.prompt };
  });
  const checkCapacity = Effect.fn("Policy.checkCapacity")(function* (
    owner: string,
    children: readonly Child[],
  ) {
    let leaves = 0;
    let limit: number | undefined;
    for (const child of children) {
      if (child.role === "leaf") leaves++;
      if (!child.admission) continue;
      const cap = child.admission.maxActiveLeaves;
      if (cap === undefined || cap < 1 || (limit !== undefined && cap !== limit))
        return yield* denied("INVALID_POLICY");
      limit = cap;
    }
    if (limit === undefined || !leaves) return;
    const [active] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
      FROM core_work_item w JOIN core_task t ON t.task_id=w.active_task_id
      WHERE w.objective_id=${owner} AND t.role='leaf'
        AND w.state IN ('reserved','running','replacing','verifying')`;
    if (!active || active.count + leaves > limit) return yield* denied("ACTIVE_LEAF_LIMIT");
  });
  const requireGate = (owner: string, revision: string, id: string, authority: string) =>
    db.addGate({ objective: owner, revision, id, authority, kind: "required_check" });
  const risk = Effect.fn("Policy.risk")(function* (
    owner: string,
    revision: string,
    evidence: string,
    change: ReviewScope,
  ) {
    const scope = { ...change, revision, evidence };
    const { result } = yield* evaluate("review", {
      revision,
      behavior: change.behavior,
      rationale: change.rationale,
      checks: change.checks,
      findings: [],
      limits: "scope assessment only",
    });
    const decision = yield* Schema.decodeUnknownEffect(assessmentSchema)(result);
    if (!decision.material) return;
    if (!change.base.trim() || !change.requirements.length || !change.interfaces.length)
      return yield* denied("INCOMPLETE_REVIEW_SCOPE");
    const key = `risk:${owner}`;
    if (!(yield* db.event(owner, key, "policy.material_risk", scope))) return;
    yield* requireGate(owner, revision, `review:${owner}`, "verification");
    yield* db.intent(key, `review:${owner}`, "policy.review", {
      ...scope,
      label: decision.label,
      role: "reviewer",
      effort: "high",
      isolation: "read_only",
    });
  });
  const record = Effect.fn("Policy.record")(function* (
    owner: string,
    child: Child,
    admission: Admission,
  ) {
    if (admission.plan.route !== child.route) return yield* denied("STALE_CAPABILITY");
    const [objective] = yield* sql<{
      current_revision_id: string;
    }>`SELECT current_revision_id FROM core_objective WHERE objective_id=${owner}`;
    if (!objective) return yield* denied("STALE_OWNER");
    const revision = objective.current_revision_id;
    yield* db.event(owner, `prediction:${child.id}`, "policy.prediction", admission);
    if (admission.plan.inspection)
      yield* requireGate(owner, revision, `inspection:${child.id}`, "primary");
    if (child.role === "reviewer") {
      if (
        child.scope.isolation !== "read_only" ||
        !isReviewerInput(admission.input) ||
        child.effort !== admission.input.effort ||
        child.route !== "primary"
      )
        return yield* denied("INVALID_REVIEWER");
      if (admission.assessment?.objective !== owner)
        return yield* denied("REVIEW_ASSESSMENT_REQUIRED");
      const proposed = admission.assessment.scope;
      if (proposed.revision !== revision) return yield* denied("STALE_REVISION");
      if ((yield* facts(`risk:${owner}`)) === undefined) {
        const { revision: candidate, evidence, ...change } = proposed;
        yield* risk(owner, candidate, evidence, change);
      }
      const cycle = `review:${owner}`;
      const claim =
        yield* sql`INSERT INTO core_review_cycle(review_cycle_id,objective_id,change_set_id,automatic_passes_consumed,reviewed_revision_id,reviewer_task_id,state,policy_version)
        VALUES(${cycle},${owner},${owner},1,${revision},${child.id},'reserved',${admission.version}) ON CONFLICT DO NOTHING RETURNING review_cycle_id`;
      if (!claim.length) return yield* denied("REVIEW_LIMIT_REACHED");
      const receipt = yield* facts(`risk:${owner}`);
      if (receipt === undefined) return yield* denied("MATERIAL_RISK_REQUIRED");
      const scope = yield* Schema.decodeUnknownEffect(riskScope)(receipt);
      if (digest(scope) !== digest(proposed)) return yield* denied("STALE_REVISION");
      yield* sql`UPDATE core_outbox SET state='acknowledged',receipt_ref=${child.id} WHERE action_key=${cycle} AND action_kind='policy.review'`;
    }
  });
  const completed = (task: string, evidence: string, status: string) =>
    Effect.flatMap(
      now,
      (
        time,
      ) => sql`INSERT INTO policy_outcome(outcome_id,task_id,objective_id,work_item_id,pack_id,pack_version,model_route,outcome,candidate_revision_id,evidence_ref,total_cost_usd_micros,cost_kind,created_at)
    SELECT t.task_id,t.task_id,w.objective_id,t.work_item_id,t.policy_pack_id,t.policy_version,t.model_route,${status === "completed" ? "ok" : status === "cancelled" ? "cancelled" : "blocked"},o.current_revision_id,${evidence},
    CASE WHEN COUNT(u.usage_id)>0 AND COUNT(u.usage_id)=COUNT(u.cost_usd_micros) AND COUNT(DISTINCT u.cost_kind)=1 THEN SUM(u.cost_usd_micros) END,
    CASE WHEN COUNT(u.usage_id)>0 AND COUNT(u.usage_id)=COUNT(u.cost_usd_micros) AND COUNT(DISTINCT u.cost_kind)=1 THEN MIN(u.cost_kind) ELSE 'unknown' END,${time}
    FROM core_task t JOIN core_work_item w USING(work_item_id) JOIN core_objective o USING(objective_id) LEFT JOIN core_usage u ON u.task_id=t.task_id
    WHERE t.task_id=${task} AND t.policy_pack_id!='core' GROUP BY t.task_id ON CONFLICT(task_id) DO NOTHING`,
    );
  const terminal = Effect.fn("Policy.terminal")(function* (
    task: string,
    evidence: string,
    status: string,
    output: string | null,
  ) {
    yield* completed(task, evidence, status);
    yield* review(task, evidence, status === "completed" ? output : null);
    if (status !== "failed") return false;
    // Transport termination can precede trusted baseline comparison. Do not wake the group yet.
    const held = yield* sql`UPDATE core_work_item SET state='verifying' WHERE active_task_id=${task}
      AND state IN ('running','reserved','verifying') AND EXISTS
      (SELECT 1 FROM core_task t WHERE t.task_id=${task} AND t.policy_pack_id!='core' AND t.model_route='budget')
      RETURNING work_item_id`;
    return held.length > 0;
  });
  const inspect = Effect.fn("Policy.inspect")(function* (
    id: string,
    inspector: string,
    revision: string,
    diff: string,
    contracts: string,
  ) {
    const task = yield* db.task(inspector);
    if (!task || task.model_route !== "primary" || !diff.trim() || !contracts.trim())
      return yield* denied("INSPECTION_REQUIRED");
    const [row] =
      yield* sql`SELECT 1 FROM core_gate WHERE gate_id=${`inspection:${id}`} AND objective_id=${task.objective_id}`;
    if (!row) return yield* denied("STALE_OWNER");
    const key = `inspection:${id}:${revision}`;
    yield* db.event(task.objective_id, key, "policy.inspected", {
      inspector,
      diff,
      contracts,
      revision,
    });
    if (!(yield* db.resolve("primary", `inspection:${id}`, revision, key)).length)
      return yield* denied("STALE_REVISION");
  });
  const recover = (
    id: string,
    epoch: number,
    failure: {
      kind: string;
      operation: string;
      request: unknown;
      baseline: string;
      candidate: string;
      diff: string;
      log: string;
      stopped: string;
    },
    next?: Child,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [prior] = yield* sql<{
          replacement_task_id: string;
        }>`SELECT replacement_task_id FROM policy_escalation WHERE source_task_id=${id}`;
        if (prior) {
          if (prior.replacement_task_id !== next?.id) return yield* denied("IDEMPOTENCY_CONFLICT");
          return prior.replacement_task_id;
        }
        const task = yield* db.task(id);
        if (!task || task.lease_epoch !== epoch) return yield* denied("STALE_OWNER");
        const key = digest([task.work_item_id, failure.operation]);
        const [op] = yield* sql<{
          transient_retries_used: number;
          effect_state: string;
          replay_evidence_kind: string;
          evidence_adapter_id: string;
          replay_evidence_ref: string;
        }>`SELECT * FROM core_operation WHERE logical_operation_id=${key}`;
        const [checks] = yield* sql<{
          baseline: string;
          candidate: string;
        }>`SELECT a.status AS baseline,b.status AS candidate FROM core_check_result a JOIN core_check_result b USING(objective_id,check_id,check_version,command_sha256,environment_sha256) WHERE a.objective_id=${task.objective_id} AND a.check_result_id=${failure.baseline} AND b.check_result_id=${failure.candidate} AND a.revision_id!=b.revision_id`;
        const receipt = yield* decodePrediction(yield* facts(`prediction:${id}`));
        const decision = yield* evaluate(
          "classify_failure",
          {
            failure_class: failure.kind,
            baseline_passed: checks?.baseline === "passed",
            candidate_failed: checks?.candidate === "failed",
            diff_ref: failure.diff,
            log_ref: failure.log,
            replaces: id,
            requested_replacement_model: next?.admission?.plan.model,
          },
          {
            active_task_id: id,
            work_item_id: task.work_item_id,
            logical_operation_id: key,
            model: receipt.plan.model,
            transient_retries_used: op?.transient_retries_used,
            mutation_uncertain: op?.effect_state === "uncertain",
            replay_evidence: {
              kind: op?.replay_evidence_kind,
              adapter_id: op?.evidence_adapter_id,
              evidence_ref: op?.replay_evidence_ref,
            },
          },
        );
        if (receipt.snapshot !== decision.snapshot) return yield* denied("STALE_POLICY");
        const result = yield* Schema.decodeUnknownEffect(recordSchema)(decision.result);
        if (result.action === "TRANSIENT_RETRY")
          return yield* db.start(id, epoch, failure.operation, failure.request);
        if (
          result.action !== "REPLACE_WITH_PRIMARY" ||
          !next?.admission ||
          next.admission.snapshot !== receipt.snapshot ||
          next.route !== "primary" ||
          next.effort !== "medium"
        )
          return yield* denied(result.deny ?? "REPLACEMENT_DENIED");
        yield* db.replace(id, epoch, next, failure.stopped);
        yield* db.event(
          task.objective_id,
          `prediction:${next.id}`,
          "policy.prediction",
          next.admission,
        );
        yield* sql`INSERT INTO policy_escalation(escalation_id,action_key,source_task_id,replacement_task_id,work_item_id,failure_class,baseline_evidence_ref,failure_evidence_ref,diff_ref,log_ref,state) VALUES(${id},${`launch:${next.id}`},${id},${next.id},${task.work_item_id},${failure.kind},${failure.baseline},${failure.candidate},${failure.diff},${failure.log},'reserved')`;
        yield* completed(id, failure.candidate, "failed");
        yield* sql`UPDATE policy_outcome SET outcome='capability_fail',baseline_revision_id=(SELECT revision_id FROM core_check_result WHERE check_result_id=${failure.baseline}) WHERE task_id=${id}`;
        return next.id;
      }),
    );
  const resolveReview = Effect.fn("Policy.resolveReview")(function* (
    owner: string,
    revision: string,
  ) {
    const cycle = `review:${owner}`;
    const key = `${cycle}:report`;
    const [report] = yield* sql<{ missing: number }>`SELECT EXISTS (
        SELECT 1 FROM json_each(e.payload_json,'$.result.checks') required
        LEFT JOIN core_check_result r ON r.objective_id=c.objective_id
          AND r.revision_id=c.reviewed_revision_id AND r.check_id=required.value
        WHERE r.status IS NULL OR r.status!='passed') AS missing
      FROM core_review_cycle c
      JOIN core_event e ON e.event_id=c.finding_report_ref AND e.objective_id=c.objective_id
      WHERE c.review_cycle_id=${cycle} AND c.reviewed_revision_id=${revision}
      AND c.state='completed' AND e.event_id=${key}
      AND json_array_length(e.payload_json,'$.result.blocking')=0
      AND json_array_length(e.payload_json,'$.result.checks')>0`;
    if (!report) return "no_clean_report";
    if (report.missing) return "needs_checks";
    yield* db.resolve("verification", cycle, revision, key);
    return "verified";
  });
  const review = Effect.fn("Policy.review")(function* (
    task: string,
    evidence: string,
    output: string | null,
  ) {
    const [cycle] = yield* sql<{
      objective_id: string;
      reviewed_revision_id: string;
      current_revision_id: string;
      review_cycle_id: string;
    }>`
      SELECT c.objective_id,c.reviewed_revision_id,c.review_cycle_id,o.current_revision_id FROM core_review_cycle c
      JOIN core_task t ON t.task_id=c.reviewer_task_id
      JOIN core_work_item w ON w.active_task_id=t.task_id AND w.lease_epoch=t.lease_epoch
      JOIN core_objective o ON o.objective_id=w.objective_id
      WHERE c.reviewer_task_id=${task} AND c.objective_id=w.objective_id AND t.role='reviewer'
      AND t.state IN ('launching','running','checkpointed')
      AND w.state IN ('running','reserved') AND c.state IN ('running','reserved') AND c.automatic_passes_consumed=1`;
    if (!cycle) return;
    const owner = cycle.objective_id;
    const revision = cycle.reviewed_revision_id;
    const report =
      cycle.current_revision_id === revision
        ? Option.getOrUndefined(decodeReport(output))
        : undefined;
    if (!report || !matchesReview(report, cycle.review_cycle_id, revision)) {
      yield* sql`UPDATE core_review_cycle SET state='inconclusive',finding_report_ref=${evidence}
        WHERE reviewer_task_id=${task}`;
      return;
    }
    const scope = yield* Schema.decodeUnknownEffect(riskScope)(yield* facts(`risk:${owner}`));
    if (scope.revision !== revision) return yield* denied("STALE_REVISION");
    yield* recordReview(owner, task, evidence, scope, report);
  });
  const recordReview = Effect.fn("Policy.recordReview")(function* (
    owner: string,
    task: string,
    evidence: string,
    scope: typeof riskScope.Type,
    report: typeof reportSchema.Type,
    reconciliation?: { issuer: string; evidence: string },
  ) {
    const revision = scope.revision;
    const { result, snapshot } = yield* evaluate("review", {
      revision,
      behavior: scope.behavior,
      checks: scope.checks,
      rationale: scope.rationale,
      limits: report.limits,
      findings: report.findings,
    });
    const admission = yield* decodePrediction(yield* facts(`prediction:${task}`));
    if (snapshot !== admission.snapshot) return yield* denied("STALE_POLICY");
    const verdict = yield* Schema.decodeUnknownEffect(assessmentSchema)(result);
    const key = `${report.cycle}:report`;
    yield* db.event(owner, key, "policy.review", {
      task,
      evidence,
      revision,
      report,
      result,
      reconciliation,
    });
    yield* sql`UPDATE core_review_cycle SET state='completed',finding_report_ref=${key}
      WHERE reviewer_task_id=${task} AND review_cycle_id=${report.cycle}`;
    if (!reconciliation && !verdict.blocking.length) yield* resolveReview(owner, revision);
  });
  const settleReview = Effect.fn("Policy.settleReview")(function* <E>(
    owner: string,
    revision: string,
    verify: (revision: string, result: typeof verification.Type) => Effect.Effect<void, E>,
  ) {
    const status = yield* resolveReview(owner, revision);
    if (status === "verified") return;
    const scope = yield* Schema.decodeUnknownEffect(riskScope)(yield* facts(`risk:${owner}`));
    const baseline = scope.revision;
    // Expiration fences the lease before terminal output arrives. Only a retired slot
    // has a disposition receipt; the deadline alone cannot authorize reconciliation.
    const [inconclusive] = yield* sql<{ reviewer_task_id: string; finding_report_ref: string }>`
      SELECT c.reviewer_task_id,COALESCE(c.finding_report_ref,e.event_id) AS finding_report_ref
      FROM core_review_cycle c LEFT JOIN core_event e
        ON e.event_id='deadline-disposition:' || c.reviewer_task_id AND e.objective_id=c.objective_id
        AND e.event_type='task.expired' AND json_extract(e.payload_json,'$.task')=c.reviewer_task_id
      WHERE c.review_cycle_id=${`review:${owner}`} AND c.objective_id=${owner}
        AND c.reviewed_revision_id=${baseline} AND c.automatic_passes_consumed=1
        AND (c.state='inconclusive' OR (c.state IN ('reserved','running') AND e.event_id IS NOT NULL))`;
    if (baseline === revision && status !== "needs_checks" && !inconclusive) return;
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    const entry = yield* readAssessment(owner, baseline, Option.getOrUndefined(fs));
    if (digest(scope) !== digest(entry.scope)) return yield* denied("STALE_REVISION");
    if (inconclusive) {
      const recovery = entry.reconciliation;
      if (!recovery) return;
      const report = Option.getOrUndefined(decodeReconciliation(recovery.report));
      if (
        recovery.reviewer !== inconclusive.reviewer_task_id ||
        !report ||
        !matchesReview(report, `review:${owner}`, baseline)
      )
        return yield* denied("INVALID_REVIEW_RECONCILIATION");
      yield* sql.withTransaction(
        recordReview(owner, recovery.reviewer, inconclusive.finding_report_ref, scope, report, {
          issuer: recovery.issuer,
          evidence: recovery.evidence,
        }),
      );
    }
    if (baseline === revision) {
      for (const result of entry.verification ?? [])
        if (scope.checks.includes(result.check)) yield* verify(revision, result);
      yield* resolveReview(owner, revision);
      return;
    }

    const fix = entry.postFix;
    if (!fix || fix.revision !== revision) return;
    const [cycle] = yield* sql<{
      review_cycle_id: string;
      automatic_passes_consumed: number;
      blocking: number;
    }>`
      SELECT c.review_cycle_id,c.automatic_passes_consumed,json_array_length(e.payload_json,'$.result.blocking') AS blocking
      FROM core_review_cycle c JOIN core_event e ON e.event_id=c.finding_report_ref
      WHERE c.review_cycle_id=${`review:${owner}`} AND c.objective_id=${owner}
        AND c.reviewed_revision_id=${baseline} AND c.reviewer_task_id=${fix.reviewer}
        AND c.state='completed' AND c.automatic_passes_consumed=1
        AND e.objective_id=c.objective_id AND e.event_type='policy.review'`;
    if (!cycle || cycle.blocking !== fix.defects.length) return yield* denied("MISSING_REVIEW");
    // Later receipts may fill gaps, but cannot swap a failed check for a different one.
    yield* sql.withTransaction(
      db.event(owner, `${cycle.review_cycle_id}:checks`, "policy.review_checks", {
        baseline,
        reviewer: fix.reviewer,
        defects: fix.defects,
      }),
    );
    for (const result of entry.verification ?? [])
      if (scope.checks.includes(result.check)) yield* verify(baseline, result);
    for (const result of fix.verification) yield* verify(revision, result);
    yield* regression(owner, baseline, revision, scope.checks, fix, cycle);
  });
  const regression = (
    owner: string,
    baseline: string,
    revision: string,
    required: readonly string[],
    fix: NonNullable<typeof hostAssessment.Type.postFix>,
    cycle: { review_cycle_id: string; automatic_passes_consumed: number },
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{
          check_id: string;
          revision_id: string;
          status: string;
          check_version: string;
          environment_sha256: string;
          command_sha256: string;
        }>`SELECT check_id,revision_id,status,check_version,environment_sha256,command_sha256
          FROM core_check_result WHERE objective_id=${owner} AND revision_id IN (${baseline},${revision})
          ORDER BY check_id,check_result_id`;
        // A later pass must not erase a failure. Compare like-for-like checks separately
        // from the operator's per-finding checks, which may be new in the fix.
        const baselineChecks: Record<string, string> = {};
        const candidate: Record<string, string> = {};
        const missing = new Set(required);
        const named = new Set([...required, ...fix.defects]);
        for (const r of rows) {
          const identity = digest([
            r.check_id,
            r.check_version,
            r.environment_sha256,
            r.command_sha256,
          ]);
          if (r.revision_id === baseline) {
            missing.delete(r.check_id);
            if (r.status === "passed") {
              baselineChecks[identity] = r.status;
              named.delete(r.check_id);
            }
          } else {
            const name = `check:${r.check_id}`;
            if (!candidate[identity] || r.status !== "passed") candidate[identity] = r.status;
            if (!candidate[name] || r.status !== "passed") candidate[name] = r.status;
          }
        }
        if (missing.size) return yield* denied("TARGETED_CHECK_REQUIRED");
        const defects = Array.from(named, (id) => `check:${id}`);
        const { result, snapshot } = yield* evaluate(
          "evaluate_regression",
          { candidate_revision_id: revision, candidate_checks: candidate },
          {
            ...cycle,
            baseline_revision_id: baseline,
            baseline_checks: baselineChecks,
            defect_checks: defects,
          },
        );
        const admission = yield* decodePrediction(yield* facts(`prediction:${fix.reviewer}`));
        if (snapshot !== admission.snapshot) return yield* denied("STALE_POLICY");
        const delta = yield* Schema.decodeUnknownEffect(deltaSchema)(result);
        if (delta.cycle !== cycle.review_cycle_id) return yield* denied("MISSING_REVIEW");
        const comparison = {
          baseline,
          revision,
          reviewer: fix.reviewer,
          defects: fix.defects,
          baselineChecks,
          candidate,
        };
        const key = `${delta.cycle}:delta:${digest(comparison)}`;
        yield* db.event(owner, key, "policy.regression", { ...comparison, delta });
        if (!delta.failed.length && delta.regression === null) {
          yield* sql`UPDATE core_gate SET revision_id=${revision},status='pending'
            WHERE gate_id=${delta.cycle} AND objective_id=${owner}
            AND authority_ref='verification' AND status IN ('pending','stale')`;
          if (!(yield* db.resolve("verification", delta.cycle, revision, key)).length)
            return yield* denied("STALE_REVISION");
        }
        return delta;
      }),
    );
  const checkpoint = Effect.fn("Policy.checkpoint")(function* (owner: string, id: string) {
    const [row] = yield* sql<{
      revision_id: string;
    }>`SELECT c.revision_id FROM core_checkpoint c JOIN core_task t USING(task_id) JOIN core_work_item w USING(work_item_id)
      WHERE c.checkpoint_id=${id} AND w.objective_id=${owner} AND c.state='committed'`;
    if (!row) return yield* denied("MISSING_CHECKPOINT");
    return row.revision_id;
  });
  const start = (owner: string, version: number, spec: State["spec"]) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const id = digest([owner, version]);
        if ((yield* checkpoint(owner, spec.checkpoint)) !== spec.revision)
          return yield* denied("STALE_BASELINE");
        for (const check of spec.checks) {
          if (
            !(yield* sql`SELECT 1 FROM core_check_result WHERE objective_id=${owner} AND revision_id=${spec.revision} AND check_id=${check} AND status='passed'`)
              .length
          )
            return yield* denied("UNVERIFIED_BASELINE");
        }
        const reply = yield* evaluate("start", spec);
        const state = yield* Schema.decodeUnknownEffect(stateSchema)(reply.result);
        if (!(yield* db.event(owner, `${id}:0`, "policy.baseline", state))) return id;
        yield* sql`INSERT INTO policy_optimization(optimization_id,objective_id,target_version,metric_name,metric_unit,direction,metric_command_ref,behavior_check_command_ref,environment_fingerprint,baseline_revision_id,original_baseline,target_value,current_value,minimum_improvement,repetitions,last_green_checkpoint_id,max_iterations,plateau_patience,per_iteration_budget_usd_micros,status) VALUES(${id},${owner},${version},${spec.name},${spec.unit},${spec.direction},${spec.command},${spec.behavior_command},${spec.environment},${spec.revision},${spec.baseline},${spec.target},${state.best},${spec.tolerance},${spec.repetitions},${state.checkpoint},${spec.max_iterations},${spec.patience},${spec.per_iteration},${state.status})`;
        if (state.status === "running") yield* requireGate(owner, spec.revision, id, "measurement");
        return id;
      }),
    );
  const measure = (
    id: string,
    task: string,
    epoch: number,
    iteration: number,
    check: string,
    sample: object,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* db.task(task);
        if (!current || current.lease_epoch !== epoch) return yield* denied("STALE_OWNER");
        const owner = current.objective_id;
        if (
          (yield* sql`SELECT 1 FROM core_outbox WHERE action_key=${`rollback:${id}:${iteration}`} AND state!='acknowledged'`)
            .length
        )
          return yield* denied("ROLLBACK_PENDING");
        const [verification] = yield* sql<{
          revision_id: string;
          status: string;
        }>`SELECT revision_id,status FROM core_check_result WHERE check_result_id=${check} AND objective_id=${owner}`;
        if (!verification) return yield* denied("MISSING_VERIFICATION");
        const prior = yield* Schema.decodeUnknownEffect(stateSchema)(
          yield* facts(`${id}:${iteration}`),
        );
        const rows = yield* sql<{
          check_id: string;
          status: string;
        }>`SELECT check_id,status FROM core_check_result WHERE objective_id=${owner} AND revision_id=${verification.revision_id}`;
        const checks = Object.fromEntries(rows.map((r) => [r.check_id, r.status === "passed"]));
        const reply = yield* evaluate("step", { ...sample, checks }, prior);
        const next = yield* Schema.decodeUnknownEffect(stateSchema)(reply.result);
        if (
          !next.rollback &&
          (yield* checkpoint(owner, next.checkpoint)) !== verification.revision_id
        )
          return yield* denied("STALE_CHECKPOINT");
        const key = `${id}:${next.iteration}`;
        const claim =
          yield* sql`UPDATE policy_optimization SET iteration=${next.iteration},last_green_checkpoint_id=${next.checkpoint},current_value=${next.best},status=${next.status} WHERE optimization_id=${id} AND objective_id=${owner} AND iteration=${iteration} AND status='running' RETURNING optimization_id`;
        if (!claim.length) return yield* denied("STALE_ITERATION");
        yield* db.event(owner, key, "policy.iteration", next);
        yield* sql`INSERT INTO policy_iteration(iteration_id,optimization_id,iteration_number,task_id,candidate_revision_id,measured_value,metric_evidence_ref,behavior_check_result_id,outcome,rollback_checkpoint_id) VALUES(${key},${id},${next.iteration},${task},${verification.revision_id},${next.measured},${next.evidence},${check},${next.outcome},${next.rollback})`;
        if (next.rollback)
          yield* db.intent(key, `rollback:${key}`, "policy.rollback", {
            checkpoint: next.rollback,
            task,
            epoch,
          });
        if (next.status === "target_met") {
          yield* sql`UPDATE core_gate SET revision_id=${verification.revision_id} WHERE gate_id=${id} AND authority_ref='measurement'`;
          if (!(yield* db.resolve("measurement", id, verification.revision_id, key)).length)
            return yield* denied("STALE_REVISION");
        }
        return next;
      }),
    );
  const rollback = Effect.fn("Policy.rollback")(function* (
    id: string,
    iteration: number,
    task: string,
    epoch: number,
    ownership: { fence: string; files: Readonly<Record<string, string>> },
  ) {
    const key = `rollback:${id}:${iteration}`;
    const claim = yield* sql.withTransaction(
      Effect.gen(function* () {
        const owner = yield* db.task(task);
        if (
          !owner ||
          owner.lease_epoch !== epoch ||
          !ownership.fence.trim() ||
          (yield* db.blockers(owner.objective_id)).operations.length
        )
          return yield* denied("RECONCILIATION_REQUIRED");
        const [row] = yield* sql<{
          checkpoint: string;
        }>`UPDATE core_outbox SET state='in_flight',delivery_attempts=delivery_attempts+1
        WHERE action_key=${key} AND state='pending' AND action_kind='policy.rollback'
        AND json_extract(payload_json,'$.task')=${task} AND json_extract(payload_json,'$.epoch')=${epoch}
        RETURNING json_extract(payload_json,'$.checkpoint') AS checkpoint`;
        if (!row) return yield* denied("STALE_ROLLBACK");
        const tree = yield* checkpoint(owner.objective_id, row.checkpoint);
        yield* db.event(owner.objective_id, `${key}:fence`, "policy.rollback.fenced", {
          tree,
          ownership,
        });
        return { tree, owner: owner.objective_id };
      }),
    );
    // No DB transaction spans Git. An interrupted or partial restore needs reconciliation, not replay.
    const { result } = yield* evaluate("restore", { tree: claim.tree, ...ownership });
    const receipt = yield* decodeRestored(result);
    if (receipt.restored !== claim.tree) return yield* denied("STALE_ROLLBACK");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* db.event(claim.owner, `${key}:restored`, "policy.rollback.restored", receipt);
        yield* sql`UPDATE core_outbox SET state='acknowledged',receipt_ref=${`${key}:restored`} WHERE action_key=${key} AND state='in_flight'`;
        yield* db.advance(claim.owner, claim.tree);
      }),
    );
  });
  const step = Effect.fn("Policy.step")(function* (
    id: string,
    task: string,
    epoch: number,
    iteration: number,
    check: string,
    sample: object,
    ownership?: { fence: string; files: Readonly<Record<string, string>> },
  ) {
    const next = yield* measure(id, task, epoch, iteration, check, sample);
    if (next.rollback) {
      if (!ownership) return yield* denied("ROLLBACK_PENDING");
      yield* rollback(id, next.iteration, task, epoch, ownership);
    }
    return next;
  });
  return {
    plan,
    checkCapacity,
    record,
    terminal,
    inspect,
    recover,
    risk,
    settleReview,
    start,
    step,
    rollback,
  };
}
