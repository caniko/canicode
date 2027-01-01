import {
  CommandId,
  type CompiledThread,
  type ExecutionRunId,
  ExecutionRunNodeState,
  type ProjectId,
  ReviewPolicy,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { IsolatedDelegation } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { denied, digest, type Child } from "../orchestration-v2/CoreLedger.ts";
import type { CoreSink } from "../orchestration-v2/CoreSink.ts";

interface ReviewerEvidence {
  readonly acceptance: string | readonly string[];
  readonly ownedDiff: string;
  readonly testOutput: string;
}

export function buildReviewerEvidencePrompt({
  acceptance,
  ownedDiff,
  testOutput,
}: ReviewerEvidence): string {
  return JSON.stringify({ acceptance, ownedDiff, testOutput });
}

export interface ReviewRequest {
  readonly runId: ExecutionRunId;
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly thread: Pick<CompiledThread, "id" | "review">;
  readonly node: Pick<
    ExecutionRunNodeState,
    | "planThreadId"
    | "status"
    | "fixCyclesUsed"
    | "worktreePath"
    | "headCommitSha"
    | "diffViolations"
  >;
  readonly evidence: ReviewerEvidence;
}

interface ReviewTarget {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly modelSelection: CompiledThread["review"]["selection"];
  readonly effort: string;
  readonly role: "reviewer";
  readonly isolation: "existing_worktree";
  readonly worktreePath: string;
  readonly writeScope: { readonly isolation: "read_only"; readonly paths: readonly [] };
}

interface ReviewSession extends ReviewTarget {
  readonly commandId: CommandId;
  readonly parentThreadId: ThreadId;
  readonly freshContext: true;
  readonly mcpTools: readonly [];
  readonly task: string;
  readonly evidence?: string;
}

interface ReviewCompletion {
  readonly status: "completed" | "failed" | "cancelled" | "interrupted";
  readonly evidence: string;
  readonly output: string | null;
}

export interface ReviewRuntime<E, R = never> {
  readonly bind: (target: ReviewTarget) => Effect.Effect<
    {
      readonly worker: IsolatedDelegation;
      readonly driver: string;
      readonly supportedRuntimeModes: readonly string[];
    },
    E,
    R
  >;
  // Return after thread.created acknowledges the launch, before waiting for a terminal event.
  readonly startFreshSession: (session: ReviewSession) => Effect.Effect<void, E, R>;
  readonly awaitResult: (threadId: ThreadId) => Effect.Effect<ReviewCompletion, E, R>;
}

const finding = Schema.Struct({
  location: TrimmedNonEmptyString,
  requirement: TrimmedNonEmptyString,
  consequence: TrimmedNonEmptyString,
  proof: Schema.Literals(["executed", "static_counterexample", "advisory"]),
  evidence: TrimmedNonEmptyString,
});
const report = Schema.Struct({ complete: Schema.Boolean, findings: Schema.Array(finding) });
const validReport = Schema.is(report);
const decodeWorker = Schema.decodeEffect(IsolatedDelegation);
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(report), {
  onExcessProperty: "error",
});
const decodeBlocking = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(finding)));
const validFixCount = Schema.is(ExecutionRunNodeState.fields.fixCyclesUsed);
const maxFixCycles = ReviewPolicy.fields.maxFixCycles.literal;

export function evaluateFixCycleDecision(reviewResult: typeof report.Type, fixCyclesUsed: number) {
  if (!reviewResult.complete || !validFixCount(fixCyclesUsed) || !validReport(reviewResult)) {
    return { decision: "blocked_handoff", findings: [] } as const;
  }
  const findings = reviewResult.findings.filter((item) => item.proof !== "advisory");
  if (!findings.length) return { decision: "pass", findings: [] } as const;
  return { decision: fixCyclesUsed < maxFixCycles ? "fix" : "blocked_handoff", findings } as const;
}

interface ReviewIntent {
  readonly objectiveId: string;
  readonly revision: string;
}

const incomplete = { complete: false, findings: [] } as const;
const instructions = `Review only the supplied evidence. Return JSON with complete (boolean) and findings (array). Each finding needs location, requirement, consequence, proof (executed, static_counterexample or advisory), and evidence. Set complete to false if unable to finish.`;

export class ReviewCoordinator<E, R = never> {
  readonly evaluateFixCycleDecision = evaluateFixCycleDecision;
  readonly dispatchIsolatedReview;
  readonly consumePolicyReviewOutbox;

  constructor(sql: SqlClient.SqlClient, core: CoreSink, runtime: ReviewRuntime<E, R>) {
    const requireUnmanagedReview = Effect.fn("ReviewCoordinator.requireUnmanagedReview")(function* (
      parent: ThreadId,
    ) {
      const owner = (yield* core.ledger.task(parent))?.objective_id ?? parent;
      const key = `review:${owner}`;
      const [required] = yield* sql<{ reason: string }>`
        SELECT 'REVIEW_LIMIT_REACHED' AS reason FROM core_review_cycle WHERE review_cycle_id=${key}
        UNION ALL
        SELECT 'POLICY_UNAVAILABLE' FROM core_outbox WHERE action_key=${key} AND action_kind='policy.review'
        LIMIT 1`;
      if (required) return yield* denied(required.reason);
    });

    const settle = Effect.fn("ReviewCoordinator.settle")(function* (
      owner: string,
      revision: string,
      task: ThreadId,
      result: ReviewCompletion,
    ) {
      // terminal is the public entry to PolicySink.review. The projection may have won the race.
      yield* sql.withTransaction(
        core.policy.terminal(task, result.evidence, result.status, result.output),
      );
      yield* core.policy.settleReview(owner, revision, (rev, check) =>
        core.verify(
          owner,
          `review-check:${digest([owner, rev, check])}`,
          rev,
          check.evidence,
          check.exitCode,
          check.check,
        ),
      );
      const [row] = yield* sql<{ blocking: string; status: string }>`
        SELECT json_extract(e.payload_json,'$.result.blocking') AS blocking, g.status
        FROM core_review_cycle c JOIN core_event e ON e.event_id=c.finding_report_ref AND e.objective_id=c.objective_id
        JOIN core_gate g ON g.gate_id=c.review_cycle_id AND g.objective_id=c.objective_id
          AND g.revision_id=c.reviewed_revision_id
        JOIN core_objective o ON o.objective_id=c.objective_id
        WHERE c.review_cycle_id=${`review:${owner}`} AND c.reviewer_task_id=${task}
          AND c.reviewed_revision_id=${revision} AND o.current_revision_id=${revision}
          AND c.state='completed' AND e.event_type='policy.review'`;
      if (!row) return incomplete;
      const blocking = Option.getOrUndefined(decodeBlocking(row.blocking));
      if (!blocking || blocking.some((item) => item.proof === "advisory")) return incomplete;
      return { complete: blocking.length > 0 || row.status === "satisfied", findings: blocking };
    });

    const dispatch = Effect.fn("ReviewCoordinator.dispatchIsolatedReview")(function* (
      input: ReviewRequest,
      intent?: ReviewIntent,
    ) {
      const { thread, node, parentThreadId, projectId } = input;
      const { worktreePath, headCommitSha: revision, fixCyclesUsed } = node;
      if (
        node.status !== "reviewing" ||
        node.planThreadId !== thread.id ||
        !validFixCount(fixCyclesUsed) ||
        !revision ||
        node.diffViolations.length
      )
        return yield* denied("INCOMPLETE_REVIEW_SCOPE");
      if (!worktreePath || !(yield* Path.Path).isAbsolute(worktreePath))
        return yield* denied("WRITE_SCOPE_UNSUPPORTED");
      const { selection, effort } = thread.review;
      // Replays, changed evidence and worker retries cannot mint another pass in the same cycle.
      const commandId = CommandId.make(`review:${digest([input.runId, thread.id, fixCyclesUsed])}`);
      const threadId = derive.delegatedTaskThread({ commandId });
      const target: ReviewTarget = {
        threadId,
        projectId,
        modelSelection: selection,
        effort,
        role: "reviewer",
        isolation: "existing_worktree",
        worktreePath,
        writeScope: { isolation: "read_only", paths: [] },
      };
      const binding = yield* runtime.bind(target);
      const worker = yield* decodeWorker(binding.worker);
      if (
        binding.driver !== "ohmypi" ||
        !thread.review.freshContext ||
        worker.threadId !== threadId ||
        worker.projectId !== projectId ||
        worker.cwd !== worktreePath ||
        !worker.worktreeProjectRoot ||
        worker.scope?.mounts.length ||
        (worker.scope && worker.scope.role !== "reviewer")
      )
        return yield* denied("WRITE_SCOPE_UNSUPPORTED");
      if (
        selection.instanceId !== worker.instanceId ||
        selection.model !== worker.model ||
        effort !== worker.effort ||
        selection.options?.length !== 1 ||
        selection.options[0]?.id !== "thinking" ||
        selection.options[0].value !== effort
      )
        return yield* denied("STALE_CAPABILITY");

      const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
      const policy = yield* core.policy.plan(
        threadId,
        selection.model,
        "reviewer",
        effort,
        false,
        true,
        parentThreadId,
        Option.getOrUndefined(fs),
      );
      const admission = policy?.admission;
      if (intent && !admission) return yield* denied("POLICY_UNAVAILABLE");
      if (
        admission &&
        (admission.plan.driver !== binding.driver ||
          admission.plan.model !== selection.model ||
          admission.input.effort !== effort)
      )
        return yield* denied("STALE_CAPABILITY");
      const assessment = admission && "assessment" in admission ? admission.assessment : undefined;
      if (admission && !assessment) return yield* denied("REVIEW_ASSESSMENT_REQUIRED");
      if (
        assessment &&
        (assessment.scope.revision !== revision ||
          (intent && (intent.objectiveId !== assessment.objective || intent.revision !== revision)))
      )
        return yield* denied("STALE_REVISION");

      const evidence = buildReviewerEvidencePrompt(input.evidence);
      const session: ReviewSession = {
        ...target,
        commandId,
        parentThreadId,
        freshContext: true,
        mcpTools: [],
        ...(policy ? { task: policy.prompt, evidence } : { task: `${instructions}\n${evidence}` }),
      };
      const child: Child = {
        id: threadId,
        node: derive.delegatedTaskNode({ commandId }),
        key: thread.id,
        route: admission?.plan.route ?? digest([selection.instanceId, selection.model]),
        ...(admission ? { admission } : {}),
        role: "reviewer",
        effort,
        grant: null,
        worker,
        permissions: digest({ scope: target.writeScope, worker }),
        capability: digest({ selection, modes: binding.supportedRuntimeModes }),
        scope: target.writeScope,
        request: session,
      };
      const claim = sql.withTransaction(
        Effect.gen(function* () {
          if (!admission) yield* requireUnmanagedReview(parentThreadId);
          if (intent) {
            // Policy.record acknowledges this claim in reserve. A refusal rolls both back.
            const claimed =
              yield* sql`UPDATE core_outbox SET state='in_flight', delivery_attempts=delivery_attempts+1
            WHERE action_key=${`review:${intent.objectiveId}`} AND action_kind='policy.review'
              AND state='pending' AND json_extract(payload_json,'$.revision')=${revision} RETURNING action_key`;
            if (!claimed.length) return false;
          }
          yield* core.reserve({
            id: commandId,
            parent: parentThreadId,
            revision,
            children: [child],
            grouped: false,
          });
          yield* core.launch(parentThreadId, child);
          return true;
        }),
      );
      // Do not allow cancellation between committing the launch and handing it to the runtime.
      const launched = yield* Effect.uninterruptible(
        Effect.tap(claim, (claimed) =>
          claimed ? runtime.startFreshSession(session) : Effect.void,
        ),
      );
      if (!launched) return;
      const acknowledged = yield* core.checkDelegatedRuntime(threadId);
      if (!acknowledged || digest(acknowledged) !== digest(worker))
        return yield* denied("STALE_CAPABILITY");
      const result = yield* runtime.awaitResult(threadId);
      // Risk may have been recorded while the ungoverned reviewer was running.
      if (!admission) yield* requireUnmanagedReview(parentThreadId);
      const review = assessment
        ? yield* settle(assessment.objective, revision, threadId, result)
        : result.status === "completed"
          ? Option.getOrElse(decodeReport(result.output), () => incomplete)
          : incomplete;
      return { reviewerThreadId: threadId, ...evaluateFixCycleDecision(review, fixCyclesUsed) };
    });
    this.dispatchIsolatedReview = (input: ReviewRequest) => dispatch(input);
    this.consumePolicyReviewOutbox = Effect.fn("ReviewCoordinator.consumePolicyReviewOutbox")(
      function* <E2, R2>(resolve: (intent: ReviewIntent) => Effect.Effect<ReviewRequest, E2, R2>) {
        const pending = yield* sql<ReviewIntent>`
        SELECT o.objective_id AS objectiveId, json_extract(q.payload_json,'$.revision') AS revision
        FROM core_outbox q JOIN core_objective o ON q.action_key='review:' || o.objective_id
        WHERE q.action_kind='policy.review' AND q.state='pending' ORDER BY q.action_key`;
        return yield* Effect.forEach(pending, (intent) =>
          Effect.result(Effect.flatMap(resolve(intent), (input) => dispatch(input, intent))).pipe(
            Effect.map((result) => ({ intent, result })),
          ),
        );
      },
    );
  }
}
