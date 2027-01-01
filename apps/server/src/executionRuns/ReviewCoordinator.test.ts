import * as NodeSqlite from "node:sqlite";
import { describe, expect, it, layer } from "@effect/vitest";
import {
  ExecutionRunId,
  ModelRoleAssignment,
  ModelRoleId,
  ModelSelection,
  PlanThreadId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { IsolatedDelegation } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import { denied } from "../orchestration-v2/CoreLedger.ts";
import { CoreSink } from "../orchestration-v2/CoreSink.ts";
import {
  buildReviewerEvidencePrompt,
  evaluateFixCycleDecision,
  ReviewCoordinator,
  type ReviewRequest,
  type ReviewRuntime,
} from "./ReviewCoordinator.ts";

const selection = ModelSelection.make({
  instanceId: ProviderInstanceId.make("ohmypi"),
  model: "openai-codex/gpt-6.3-astra",
  options: [{ id: "thinking", value: "high" }],
});
const id = PlanThreadId.make("T4");
const revision = "abc123";
const objective = "main";
const request: ReviewRequest = {
  runId: ExecutionRunId.make("run:1"),
  parentThreadId: ThreadId.make(objective),
  projectId: ProjectId.make("project:1"),
  thread: {
    id,
    review: ModelRoleAssignment.make({
      role: ModelRoleId.make("reviewer"),
      source: "thread",
      selection,
      effort: "high",
      freshContext: true,
    }),
  },
  node: {
    planThreadId: id,
    status: "reviewing",
    worktreePath: "/work/one",
    headCommitSha: revision,
    fixCyclesUsed: 0,
    diffViolations: [],
  },
  evidence: {
    acceptance: ["Reject duplicate writes"],
    ownedDiff: "diff --git a/a b/a\n+reserve()",
    testOutput: "1 passed",
  },
};
const defect = {
  location: "a:1",
  requirement: "Reject duplicate writes",
  consequence: "The request runs twice",
  proof: "static_counterexample",
  evidence: "Two callers can acquire the same slot before either writes",
} as const;
const advisory = { ...defect, proof: "advisory" } as const;
const assessment = {
  objective,
  scope: {
    revision,
    base: "base",
    behavior: ["reserve"],
    rationale: "idempotence",
    checks: ["unit"],
    requirements: ["one writer"],
    interfaces: ["reserve()"],
    evidence: "receipt:1",
  },
} as const;
const policy = {
  prompt: "reviewer.md\nReview the admitted change only.\nReturn only JSON.",
  admission: {
    pack: "active",
    version: "1",
    snapshot: "pinned",
    maxActiveLeaves: 1,
    assessment,
    input: {
      model: selection.model,
      role: "reviewer",
      effort: "high",
      mode: "standard",
      grant: false,
      isolated_read_only: true,
      forecast: undefined,
    },
    plan: {
      driver: "ohmypi",
      route: "primary",
      model: selection.model,
      inspection: false,
      prediction: null,
    },
  },
} as const;

const fixture = Effect.gen(function* () {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(":memory:")),
    (db) => Effect.sync(() => db.close()),
  );
  db.exec(`
    CREATE TABLE core_outbox(action_key PRIMARY KEY,action_kind,state,payload_json,receipt_ref,delivery_attempts DEFAULT 0);
    CREATE TABLE core_objective(objective_id PRIMARY KEY,current_revision_id);
    CREATE TABLE core_event(event_id PRIMARY KEY,objective_id,event_type,payload_json);
    CREATE TABLE core_review_cycle(review_cycle_id PRIMARY KEY,objective_id,change_set_id,automatic_passes_consumed,
      reviewed_revision_id,reviewer_task_id,state,policy_version,finding_report_ref);
    CREATE TABLE core_gate(gate_id PRIMARY KEY,objective_id,status,revision_id);
    INSERT INTO core_objective VALUES('main','abc123');
  `);
  const execute = (query: string, params: readonly unknown[]) =>
    Effect.sync(() => db.prepare(query).all(...(params as NodeSqlite.SQLInputValue[])));
  const executeValues = (query: string, params: readonly unknown[]) =>
    Effect.map(execute(query, params), (rows) => rows.map(Object.values));
  const sql = yield* SqlClient.make({
    driver: "node:sqlite",
    compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [],
    acquirer: Effect.succeed({
      execute,
      executeRaw: execute,
      executeUnprepared: execute,
      executeValues,
      executeValuesUnprepared: executeValues,
      executeStream: (query, params) => Stream.fromIterableEffect(execute(query, params)),
    }),
  }).pipe(Effect.provide(Reactivity.layer));
  const core = new CoreSink(sql);
  vi.spyOn(core.ledger, "task").mockReturnValue(Effect.undefined);
  const plan = vi.spyOn(core.policy, "plan").mockReturnValue(Effect.undefined);
  vi.spyOn(core.ledger, "event").mockImplementation((owner, key, kind, value) =>
    Effect.as(
      sql`INSERT INTO core_event VALUES(${key},${owner},${kind},${JSON.stringify(value)})`,
      true,
    ),
  );
  const reserve = vi.spyOn(core, "reserve").mockImplementation(({ children }) =>
    Effect.gen(function* () {
      for (const child of children) {
        if (child.admission) yield* core.policy.record(objective, child, child.admission);
        yield* sql`INSERT OR IGNORE INTO core_outbox(action_key,action_kind,state,payload_json)
        VALUES(${`launch:${child.id}`},'delegate','pending',${JSON.stringify(child)})`;
      }
      return undefined;
    }),
  );
  const launch = vi.spyOn(core, "launch").mockImplementation((_, child) =>
    Effect.gen(function* () {
      const claimed =
        yield* sql`UPDATE core_outbox SET state='in_flight' WHERE action_key=${`launch:${child.id}`}
      AND state='pending' RETURNING action_key`;
      if (!claimed.length) return yield* denied("RECONCILIATION_REQUIRED");
    }),
  );
  const blocking: Array<typeof defect> = [];
  const terminal = vi.spyOn(core.policy, "terminal").mockImplementation((task) =>
    Effect.gen(function* () {
      yield* sql`UPDATE core_review_cycle SET state='completed',finding_report_ref='report' WHERE reviewer_task_id=${task}`;
      yield* sql`INSERT INTO core_event VALUES('report','main','policy.review',${JSON.stringify({ result: { blocking } })})`;
      return false;
    }),
  );
  const settle = vi
    .spyOn(core.policy, "settleReview")
    .mockReturnValue(
      Effect.as(
        sql`UPDATE core_gate SET status='satisfied' WHERE gate_id='review:main'`,
        undefined,
      ),
    );
  const workerFor = (threadId: string): IsolatedDelegation => ({
    version: 1,
    threadId,
    projectId: request.projectId,
    worktreeProjectRoot: "/project",
    cwd: "/work/one",
    directoryId: "1:2",
    launcher: "/sandbox",
    instanceId: selection.instanceId,
    model: selection.model,
    effort: "high",
    runtimeMode: "full-access",
    interactionMode: "default",
    scope: { role: "reviewer", mounts: [] },
  });
  const checkRuntime = vi
    .spyOn(core, "checkDelegatedRuntime")
    .mockImplementation((thread) => Effect.succeed(workerFor(thread)));
  const runtime: ReviewRuntime<never> = {
    bind: ({ threadId }) =>
      Effect.succeed({
        worker: workerFor(threadId),
        driver: "ohmypi",
        supportedRuntimeModes: ["full-access"],
      }),
    startFreshSession: ({ threadId }) =>
      Effect.sync(() => {
        db.prepare(
          "UPDATE core_outbox SET state='acknowledged' WHERE action_key=? AND state='in_flight'",
        ).run(`launch:${threadId}`);
      }),
    awaitResult: () =>
      Effect.succeed({
        status: "completed",
        evidence: "terminal:1",
        output: '{"complete":true,"findings":[]}',
      }),
  };
  const start = vi.spyOn(runtime, "startFreshSession");
  const result = vi.spyOn(runtime, "awaitResult");
  const coordinator = new ReviewCoordinator(sql, core, runtime);
  const pending = () => {
    db.exec("INSERT INTO core_gate VALUES('review:main','main','pending','abc123')");
    const payload = JSON.stringify({
      ...assessment.scope,
      label: "material",
      role: "reviewer",
      effort: "high",
      isolation: "read_only",
    });
    db.prepare("INSERT INTO core_event VALUES('risk:main','main','policy.material_risk',?)").run(
      JSON.stringify(assessment.scope),
    );
    db.prepare(
      "INSERT INTO core_outbox(action_key,action_kind,state,payload_json) VALUES('review:main','policy.review','pending',?)",
    ).run(payload);
  };
  return {
    db,
    coordinator,
    plan,
    reserve,
    launch,
    start,
    checkRuntime,
    result,
    terminal,
    settle,
    pending,
    blocking,
  };
});

layer(Path.layer)("ReviewCoordinator", (it) => {
  it.effect(
    "sends only allowlisted evidence to a fresh read-only session on the exact checkout and route",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const input = {
          ...request,
          transcript: "private parent",
          thread: { ...request.thread, prompt: "private brief" },
          evidence: { ...request.evidence, transcript: "private transcript" },
        };
        expect(JSON.parse(buildReviewerEvidencePrompt(input.evidence))).toEqual(request.evidence);
        expect(yield* f.coordinator.dispatchIsolatedReview(input)).toMatchObject({
          decision: "pass",
        });
        const session = f.start.mock.calls[0]?.[0];
        expect(session).toMatchObject({
          freshContext: true,
          mcpTools: [],
          role: "reviewer",
          modelSelection: selection,
          effort: "high",
          writeScope: { isolation: "read_only", paths: [] },
          isolation: "existing_worktree",
          worktreePath: "/work/one",
          task: expect.stringContaining(buildReviewerEvidencePrompt(request.evidence)),
        });
        expect(JSON.stringify([session, f.reserve.mock.calls])).not.toContain("private");
        expect(f.checkRuntime).toHaveBeenCalledWith(session?.threadId);
        expect(f.plan).toHaveBeenCalledWith(
          session?.threadId,
          selection.model,
          "reviewer",
          "high",
          false,
          true,
          objective,
          undefined,
        );
      }),
  );

  it.effect(
    "fences a replay even with different evidence, but uses a fresh reviewer after a fix",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const first = yield* f.coordinator.dispatchIsolatedReview(request);
        const replay = yield* Effect.flip(
          f.coordinator.dispatchIsolatedReview({
            ...request,
            evidence: { ...request.evidence, testOutput: "changed" },
          }),
        );
        expect(replay.message).toBe("RECONCILIATION_REQUIRED");
        const next = yield* f.coordinator.dispatchIsolatedReview({
          ...request,
          node: { ...request.node, fixCyclesUsed: 1 },
        });
        expect(next?.reviewerThreadId).not.toBe(first?.reviewerThreadId);
        expect(f.start).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("does not run on a scope violation, substitute a model or lower effort", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const dispatch = f.coordinator.dispatchIsolatedReview;
      expect(
        (yield* Effect.flip(
          dispatch({ ...request, node: { ...request.node, diffViolations: ["unowned"] } }),
        )).message,
      ).toBe("INCOMPLETE_REVIEW_SCOPE");
      expect(
        (yield* Effect.flip(
          dispatch({ ...request, node: { ...request.node, status: "verifying_diff" } }),
        )).message,
      ).toBe("INCOMPLETE_REVIEW_SCOPE");
      f.plan.mockReturnValue(
        Effect.succeed({
          ...policy,
          admission: { ...policy.admission, plan: { ...policy.admission.plan, model: "other" } },
        }),
      );
      expect((yield* Effect.flip(dispatch(request))).message).toBe("STALE_CAPABILITY");
      const review = { ...request.thread.review, effort: "xhigh" };
      expect((yield* Effect.flip(dispatch({ ...request, thread: { id, review } }))).message).toBe(
        "STALE_CAPABILITY",
      );
      expect(f.reserve).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
    }),
  );

  it.effect("refuses an unacknowledged sandbox instead of trusting a terminal result", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.checkRuntime.mockReturnValue(Effect.undefined);
      expect((yield* Effect.flip(f.coordinator.dispatchIsolatedReview(request))).message).toBe(
        "STALE_CAPABILITY",
      );
      expect(f.result).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "consumes only pending policy reviews once, preserving the pack prompt and settling its receipt",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        f.pending();
        f.db.exec(`INSERT INTO core_outbox(action_key,action_kind,state,payload_json) VALUES
      ('review:old','policy.review','acknowledged','{}'), ('rollback:1','policy.rollback','pending','{}')`);
        f.plan.mockReturnValue(Effect.succeed(policy));
        const resolve = vi.fn(() => Effect.succeed(request));
        const consume = f.coordinator.consumePolicyReviewOutbox(resolve);
        expect(yield* consume).toMatchObject([{ result: { success: { decision: "pass" } } }]);
        expect(yield* consume).toEqual([]);
        expect(resolve.mock.calls).toEqual([[{ objectiveId: objective, revision }]]);
        expect(f.start).toHaveBeenCalledTimes(1);
        const session = f.start.mock.calls[0]?.[0];
        expect(session?.task).toBe(policy.prompt);
        expect(session?.evidence).toBe(buildReviewerEvidencePrompt(request.evidence));
        expect(
          f.db
            .prepare(
              "SELECT state,receipt_ref,delivery_attempts FROM core_outbox WHERE action_key='review:main'",
            )
            .get(),
        ).toEqual({ state: "acknowledged", receipt_ref: session?.threadId, delivery_attempts: 1 });
        expect(f.terminal).toHaveBeenCalledWith(
          session?.threadId,
          "terminal:1",
          "completed",
          '{"complete":true,"findings":[]}',
        );
        expect(f.settle).toHaveBeenCalledWith(objective, revision, expect.any(Function));
      }),
  );

  it.effect("uses the pack's blocking verdict, not the reviewer's raw clean output", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.pending();
      f.plan.mockReturnValue(Effect.succeed(policy));
      f.blocking.push(defect);
      expect(yield* f.coordinator.dispatchIsolatedReview(request)).toMatchObject({
        decision: "fix",
        findings: [defect],
      });
    }),
  );

  it.effect("cannot pass a pending policy review by dispatching directly without admission", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.pending();
      const outcome = yield* Effect.result(f.coordinator.dispatchIsolatedReview(request));
      expect(outcome).toMatchObject({ failure: { message: "POLICY_UNAVAILABLE" } });
      expect(f.reserve).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      expect(
        f.db.prepare("SELECT state FROM core_outbox WHERE action_key='review:main'").get(),
      ).toEqual({ state: "pending" });
    }),
  );

  it.effect("cannot start a second pass after the pack is disabled", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.pending();
      f.plan.mockReturnValueOnce(Effect.succeed(policy));
      yield* f.coordinator.dispatchIsolatedReview(request);
      const next = { ...request, node: { ...request.node, fixCyclesUsed: 1 } };
      const refusal = yield* Effect.flip(f.coordinator.dispatchIsolatedReview(next));
      expect(refusal.message).toBe("REVIEW_LIMIT_REACHED");
      expect(f.start).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("rejects raw output if policy review becomes mandatory during a session", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.result.mockImplementationOnce(() =>
        Effect.sync(() => {
          f.pending();
          return {
            status: "completed" as const,
            evidence: "event",
            output: '{"complete":true,"findings":[]}',
          };
        }),
      );
      const outcome = yield* Effect.result(f.coordinator.dispatchIsolatedReview(request));
      expect(outcome).toMatchObject({ failure: { message: "POLICY_UNAVAILABLE" } });
    }),
  );

  it.effect(
    "leaves the intent pending on missing admission or REVIEW_LIMIT_REACHED, without a fallback launch",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        f.pending();
        const consume = f.coordinator.consumePolicyReviewOutbox(() => Effect.succeed(request));
        expect(yield* consume).toMatchObject([
          { result: { failure: { message: "POLICY_UNAVAILABLE" } } },
        ]);
        f.plan.mockReturnValue(Effect.succeed(policy));
        f.db.exec("INSERT INTO core_review_cycle(review_cycle_id) VALUES('review:main')");
        expect(yield* consume).toMatchObject([
          { result: { failure: { message: "REVIEW_LIMIT_REACHED" } } },
        ]);
        expect(
          f.db
            .prepare(
              "SELECT state,delivery_attempts FROM core_outbox WHERE action_key='review:main'",
            )
            .get(),
        ).toEqual({ state: "pending", delivery_attempts: 0 });
        expect(f.launch).not.toHaveBeenCalled();
        expect(f.start).not.toHaveBeenCalled();
      }),
  );

  it.effect("cannot pass an unsatisfied policy gate or a malformed result", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.result.mockReturnValueOnce(
        Effect.succeed({ status: "completed", evidence: "event", output: "looks good" }),
      );
      expect(yield* f.coordinator.dispatchIsolatedReview(request)).toMatchObject({
        decision: "blocked_handoff",
      });
      f.pending();
      f.plan.mockReturnValue(Effect.succeed(policy));
      f.settle.mockReturnValue(Effect.undefined);
      const next = { ...request, node: { ...request.node, fixCyclesUsed: 1 } };
      expect(
        yield* f.coordinator.consumePolicyReviewOutbox(() => Effect.succeed(next)),
      ).toMatchObject([{ result: { success: { decision: "blocked_handoff" } } }]);
    }),
  );
});

describe("evaluateFixCycleDecision", () => {
  it.each([
    [0, "fix"],
    [1, "fix"],
    [2, "blocked_handoff"],
  ] as const)("after %i fixes: %s with only proven defects", (used, decision) => {
    expect(
      evaluateFixCycleDecision({ complete: true, findings: [advisory, defect] }, used),
    ).toEqual({ decision, findings: [defect] });
  });
  it("passes a clean final review but never treats incomplete evidence as clean", () => {
    expect(evaluateFixCycleDecision({ complete: true, findings: [advisory] }, 2).decision).toBe(
      "pass",
    );
    expect(evaluateFixCycleDecision({ complete: false, findings: [] }, 0).decision).toBe(
      "blocked_handoff",
    );
    expect(
      evaluateFixCycleDecision({ complete: true, findings: [{ ...defect, evidence: "" }] }, 0)
        .decision,
    ).toBe("blocked_handoff");
  });
});
