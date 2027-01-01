import * as NodeServices from "@effect/platform-node/NodeServices";
import type { IsolatedDelegation } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  CompiledExecutionPlan,
  type CompiledThread,
  EnvironmentId,
  EventId,
  type ExecutionRun,
  type ExecutionRunsStartInput,
  ModelRoleId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  PlanId,
  PlanThreadId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as SqlClient from "effect/sql/SqlClient";
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Scope,
  Stream,
} from "effect";
import { describe, expect, it } from "@effect/vitest";
import { renderTask } from "../../../../packages/shared/src/executionPlan/compile.ts";
import { ExecutionPlanRouting } from "../executionPlans/Routing.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { layerWithRegistry } from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  ThreadLaunchService,
  type ThreadLaunchInput,
} from "../orchestration-v2/ThreadLaunchService.ts";
import * as Plans from "../persistence/ExecutionPlans.ts";
import executionRunsMigration from "../persistence/Migrations/140_ExecutionRuns.ts";
import * as Runs from "../persistence/ExecutionRuns.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { executionGit } from "./BaseRefAssembler.ts";
import {
  ExecutionRunReviewRuntime,
  ExecutionRunSchedulerService,
  layer,
} from "./SchedulerService.ts";

const projectId = ProjectId.make("scheduler-project");
const instanceId = ProviderInstanceId.make("ohmypi");
const preparedPlanId = PlanId.make("scheduler-plan");
const createdAt = "2026-01-01T00:00:00.000Z";
const input: ExecutionRunsStartInput = {
  projectId,
  preparedPlanId,
  requestId: "scheduler-start",
  baseBranchRef: "main",
  maxConcurrency: 2,
  expectedRolesRevision: 0,
  expectedPolicySnapshot: null,
};
// T0 is the frontier's special root, not an ordinary independent task.
const id = (i: number) => PlanThreadId.make(`T${i + 1}`);
const selection = { instanceId, model: "replay", options: [{ id: "thinking", value: "xhigh" }] };
const assignment = {
  role: ModelRoleId.make("worker"),
  source: "plan",
  selection,
  effort: "xhigh",
  freshContext: true,
} as const;

function plan(dependencies: number[][]) {
  const waves: PlanThreadId[][] = [];
  const depth: number[] = [];
  const threads = dependencies.map((parents, i): CompiledThread => {
    const level = Math.max(-1, ...parents.map((p) => depth[p]!)) + 1;
    depth[i] = level;
    (waves[level] ??= []).push(id(i));
    return {
      id: id(i),
      displayLabel: `Thread ${i}`,
      title: `Task ${i}`,
      section: "C",
      kind: "micro",
      prompt: `Implement ${i}`,
      ownedFiles: [`${i}.txt`],
      readOnlyRefs: ["base.txt"],
      dependsOn: parents.map(id),
      estPeakContext: 100,
      runWhy: "Implement",
      reviewWhy: "Review",
      run: assignment,
      review: { ...assignment, role: ModelRoleId.make("reviewer") },
    };
  });
  return CompiledExecutionPlan.make({
    version: 1,
    title: "Replay",
    projectId,
    environmentId: EnvironmentId.make("local"),
    rolesRevision: 0,
    policySnapshot: null,
    handoffMaxWords: 250,
    budget: { window: 200000, ceiling: 195000, target: 150000, handoff: 170000, stop: 180000 },
    reviewPolicy: {
      freshContext: true,
      inputs: ["acceptance", "ownedDiff", "testOutput"],
      maxPasses: 1,
      maxFixCycles: 2,
    },
    threads,
    waves,
    maxParallelism: Math.max(...waves.map((wave) => wave.length)),
    edges: threads.flatMap((t) => t.dependsOn.map((from) => ({ from, to: t.id }))),
    criticalPath: waves.map((wave) => wave[0]!),
    initialFrontier: waves[0]!,
  });
}

const replay = layerWithRegistry(
  { name: "execution-scheduler" },
  Layer.mock(ProviderAdapterRegistryV2)({ list: () => Effect.succeed([instanceId]) }),
  { databaseLayer: layerMemory, runEffectWorker: false },
);
const persistence = Layer.merge(Plans.layer, Runs.layer).pipe(Layer.provideMerge(layerMemory));

type Worker = { request: ThreadLaunchInput; path: string; turn: OrchestrationV2Run };
const setup = Effect.fnUntraced(function* (dependencies: number[][]) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`SELECT 1 FROM sqlite_master WHERE name='execution_runs'`;
  if (!tables.length) yield* executionRunsMigration;
  let sequence = 0;
  const eventId = () => EventId.make(`replay:${++sequence}`);
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "scheduler-test-" });
  const root = join(tmp, "root");
  yield* executionGit(tmp)(["init", "-q", "-b", "main", root]);
  const git = executionGit(root);
  yield* git(["config", "commit.gpgsign", "false"]);
  yield* git(["config", "user.name", "Scheduler fixture"]);
  yield* git(["config", "user.email", "fixture@example.invalid"]);
  yield* fs.writeFileString(join(root, "base.txt"), "base\n");
  yield* git(["add", "base.txt"]);
  const tree = (yield* git(["write-tree"])).trim();
  const base = (yield* git(["commit-tree", tree, "-m", "base"])).trim();
  yield* git(["update-ref", "refs/heads/main", base]);
  const compiled = plan(dependencies);
  const plans = yield* Plans.ExecutionPlansRepository;
  yield* plans.insertPreparedIdempotent({
    projectId,
    requestId: "prepare",
    requestHash: "hash",
    expectedRolesRevision: 0,
    plan: { planId: preparedPlanId, source: "Replay", createdAt, compiled },
  });
  const threads = yield* OrchestratorV2;
  const sink = yield* EventSinkV2;
  const launches = yield* Queue.unbounded<Worker>();
  const requests: ThreadLaunchInput[] = [];
  const reviews: string[] = [];
  const acknowledged = new Map<string, IsolatedDelegation>();
  const config = {
    deny: false,
    drift: false,
    fixes: 0,
    holdAdmission: false,
    changeDuringReview: false,
    rejectStop: false,
  };
  const admitting = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let checks = 0;
  const event = (event: OrchestrationV2DomainEvent) =>
    sink.write({ events: [event] }).pipe(Effect.orDie);
  const services = Layer.mergeAll(
    Layer.succeed(OrchestratorV2, {
      ...threads,
      dispatch: (command) =>
        Effect.gen(function* () {
          if (config.rejectStop && command.type === "thread.stop") {
            return yield* threads.dispatch({
              ...command,
              commandId: CommandId.make("replay:stale-stop"),
              expectedRunId: RunId.make("stale"),
            });
          }
          const ack = yield* threads.dispatch(command);
          // The provider is driven by the test, not the live effect worker.
          if (command.type === "thread.stop") {
            const current = yield* threads.getThreadProjection(command.threadId);
            const turn = current.runs.find((r) => r.id === command.expectedRunId);
            if (!turn) return yield* Effect.die("Stop did not target a worker run");
            const occurredAt = yield* DateTime.now;
            yield* event({
              type: "run.updated",
              id: eventId(),
              threadId: turn.threadId,
              occurredAt,
              payload: { ...turn, status: "interrupted", completedAt: occurredAt },
            });
          }
          return ack;
        }),
    }),
    // The replay registry has no isolated subprocess. Acknowledge only sessions
    // that passed the real coordinator's reservation and thread creation.
    Layer.succeed(EventSinkV2, {
      ...sink,
      core: Effect.map(sink.core, (core) => ({
        ...core,
        checkDelegatedRuntime: (thread: string) => Effect.sync(() => acknowledged.get(thread)),
      })),
    }),
    Layer.mock(ProjectService)({
      getById: () =>
        Effect.succeedSome({
          id: projectId,
          title: "Test",
          workspaceRoot: root,
          createdAt,
          updatedAt: createdAt,
          deletedAt: null,
          defaultModelSelection: selection,
          scripts: [],
        }),
    }),
    Layer.mock(ExecutionPlanRouting)({
      checkBindings: (_, bindings) =>
        Effect.gen(function* () {
          if (++checks > 1 && config.holdAdmission) {
            yield* Deferred.succeed(admitting, undefined);
            yield* Deferred.await(release);
          }
          return {
            results: config.deny ? [] : [...bindings],
            diagnostics: [],
            policySnapshot: config.drift ? "other" : null,
          };
        }),
    }),
    Layer.mock(ThreadLaunchService)({
      checkWorktreeBase: ({ workspaceStrategy }) =>
        Effect.sync(() => {
          expect(workspaceStrategy).toEqual({
            type: "worktree",
            baseRef: "main",
            startFromOrigin: false,
          });
        }),
      launch: (request) =>
        Effect.gen(function* () {
          const threadId = request.threadId!;
          const strategy = request.workspaceStrategy;
          const path =
            strategy.type === "existing_worktree" ? strategy.worktreePath : join(tmp, threadId);
          if (strategy.type === "worktree") {
            expect(strategy.startFromOrigin).toBe(false);
            yield* git(["worktree", "add", "-q", "--detach", path, strategy.baseRef]).pipe(
              Effect.provide(NodeServices.layer),
            );
          }
          requests.push(request);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: request.commandId,
            projectId,
            threadId,
            title: request.title,
            modelSelection: request.modelSelection,
            runtimeMode: request.runtimeMode,
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
            worktreePath: path,
            branch: null,
          });
          const occurredAt = yield* DateTime.now;
          const turn: OrchestrationV2Run = {
            threadId,
            id: RunId.make(`run:${threadId}`),
            ordinal: 1,
            modelSelection: selection,
            providerInstanceId: instanceId,
            providerThreadId: null,
            activeAttemptId: null,
            rootNodeId: NodeId.make(`node:${threadId}`),
            userMessageId: request.initialMessage!.messageId!,
            status: "running",
            checkpointId: null,
            contextHandoffId: null,
            requestedAt: occurredAt,
            startedAt: occurredAt,
            completedAt: null,
          };
          yield* event({ type: "run.created", threadId, occurredAt, id: eventId(), payload: turn });
          const projection = yield* threads.getThreadProjection(threadId);
          yield* Queue.offer(launches, { request, path, turn });
          return { threadId, projection, resumed: false };
        }).pipe(Effect.orDie),
    }),
    Layer.succeed(ExecutionRunReviewRuntime, {
      bind: (target) =>
        Effect.gen(function* () {
          const stat = yield* fs.stat(target.worktreePath);
          return {
            driver: "ohmypi",
            supportedRuntimeModes: ["approval-required"],
            worker: {
              version: 1 as const,
              threadId: target.threadId,
              projectId,
              cwd: target.worktreePath,
              worktreeProjectRoot: root,
              directoryId: `${stat.dev}:${Option.getOrThrow(stat.ino)}`,
              launcher: "replay",
              instanceId,
              runtimeMode: "approval-required" as const,
              model: selection.model,
              effort: target.effort,
              interactionMode: "default" as const,
            },
          };
        }),
      startFreshSession: (session) =>
        Effect.gen(function* () {
          expect(session.writeScope).toEqual({ isolation: "read_only", paths: [] });
          expect(session.freshContext).toBe(true);
          const worker = yield* (yield* sink.core).launchingWorker(session.threadId);
          if (!worker) return yield* Effect.die("Missing reserved reviewer");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: session.commandId,
            projectId,
            threadId: session.threadId,
            title: "Review",
            modelSelection: session.modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "system",
            creationSource: "server",
            worktreePath: session.worktreePath,
            branch: null,
          });
          acknowledged.set(session.threadId, worker);
          reviews.push(session.evidence ?? session.task);
          if (config.changeDuringReview)
            yield* fs.writeFileString(
              join(session.worktreePath, "0.txt"),
              "changed during review\n",
            );
        }),
      awaitResult: () =>
        Effect.sync(() => ({
          status: "completed" as const,
          evidence: "replay",
          output: JSON.stringify({
            complete: true,
            findings:
              reviews.length <= config.fixes
                ? [
                    {
                      location: "0.txt",
                      requirement: "Test",
                      consequence: "wrong result",
                      proof: "executed",
                      evidence: "failed check",
                    },
                  ]
                : [],
          }),
        })),
    }),
  );
  const schedulerLayer = layer.pipe(Layer.provide(services));
  const parent = yield* Effect.scope;
  const servicesContext = yield* Effect.context<Layer.Services<typeof schedulerLayer>>();
  const create = Effect.gen(function* () {
    const scope = yield* Scope.fork(parent, "sequential");
    const context = yield* Layer.buildWithScope(schedulerLayer, scope);
    const scheduler = yield* ExecutionRunSchedulerService.pipe(Effect.provide(context));
    return { scheduler, scope };
  }).pipe(Effect.provide(servicesContext));
  let { scheduler, scope } = yield* create;
  const restart = Effect.gen(function* () {
    yield* Scope.close(scope, Exit.void);
    ({ scheduler, scope } = yield* create);
    yield* scheduler.recoverActiveRunsOnStartup();
    return scheduler;
  });
  const update = Effect.fnUntraced(function* (
    worker: Worker,
    status: "running" | "completed" | "failed" | "interrupted",
  ) {
    const occurredAt = yield* DateTime.now;
    yield* event({
      type: "run.updated",
      id: eventId(),
      threadId: worker.turn.threadId,
      occurredAt,
      payload: { ...worker.turn, status, completedAt: status === "running" ? null : occurredAt },
    });
  });
  const capture = Effect.fnUntraced(function* (
    { turn }: Worker,
    status: "ready" | "error" = "ready",
  ) {
    const occurredAt = yield* DateTime.now;
    yield* event({
      type: "checkpoint.captured",
      id: eventId(),
      threadId: turn.threadId,
      occurredAt,
      payload: {
        id: CheckpointId.make(`cp:${turn.id}`),
        scopeId: CheckpointScopeId.make(`scope:${turn.id}`),
        threadId: turn.threadId,
        nodeId: turn.rootNodeId!,
        runId: turn.id,
        ref: CheckpointRef.make("refs/test/checkpoint"),
        status,
        files: [],
        capturedAt: occurredAt,
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
      },
    });
  });
  const complete = Effect.fnUntraced(function* (worker: Worker, file?: string) {
    if (file) yield* fs.writeFileString(join(worker.path, file), `${file}\n`);
    yield* update(worker, "completed");
    yield* capture(worker);
  });
  const compact = Effect.fnUntraced(function* ({ turn }: Worker) {
    const occurredAt = yield* DateTime.now;
    yield* event({
      type: "turn-item.updated",
      id: eventId(),
      threadId: turn.threadId,
      occurredAt,
      payload: {
        type: "compaction",
        id: TurnItemId.make(`compaction:${turn.id}`),
        threadId: turn.threadId,
        runId: turn.id,
        nodeId: turn.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: occurredAt,
        completedAt: occurredAt,
        updatedAt: occurredAt,
        driver: null,
      },
    });
  });
  const wait = Effect.fnUntraced(function* (
    run: ExecutionRun,
    predicate: (r: ExecutionRun) => boolean,
  ) {
    const key = { projectId, runId: run.id };
    const result = yield* scheduler.subscribeEvents(key).pipe(
      Stream.mapEffect(() => scheduler.get(key)),
      Stream.filter(({ run }) => !!run && (predicate(run) || run.status === "failed")),
      Stream.runHead,
    );
    const current = Option.getOrThrow(result).run!;
    if (!predicate(current)) throw new Error(JSON.stringify(current.nodes));
    return current;
  });
  const take = (run: ExecutionRun) =>
    Effect.raceFirst(
      Queue.take(launches),
      wait(run, (r) => r.status === "failed").pipe(
        Effect.flatMap((r) => Effect.die(new Error(JSON.stringify(r.nodes)))),
      ),
    );
  return {
    scheduler,
    restart,
    forgetStart: (run: ExecutionRun) =>
      sql`DELETE FROM execution_run_events WHERE run_id = ${run.id} AND type = 'run.started'`,
    admitting,
    release,
    compiled,
    config,
    requests,
    reviews,
    take,
    update,
    capture,
    complete,
    compact,
    wait,
    fs,
    join,
    threads,
  };
});

function scenario<A, E>(
  dependencies: number[][],
  test: (fixture: Effect.Success<ReturnType<typeof setup>>) => Effect.Effect<A, E>,
) {
  return setup(dependencies).pipe(
    Effect.flatMap(test),
    Effect.scoped,
    Effect.provide(Layer.mergeAll(replay, persistence, NodeServices.layer)),
  );
}
const control = (run: ExecutionRun) => ({
  projectId,
  runId: run.id,
  expectedRevision: run.revision,
});
const completed = (run: ExecutionRun) => run.status === "completed";

describe("ExecutionRunSchedulerService", () => {
  it.live(
    "pins the base and eagerly assembles a diamond across waves, only after completion and capture",
    () =>
      scenario(
        [[], [0], [0], [1], [2, 3]],
        ({
          scheduler,
          requests,
          reviews,
          compiled,
          take,
          complete,
          update,
          capture,
          wait,
          fs,
          join,
        }) =>
          Effect.gen(function* () {
            const { run } = yield* scheduler.start(input);
            const root = yield* take(run);
            expect(root.request.initialMessage?.text).toBe(
              renderTask(compiled.threads[0]!, compiled.budget),
            );
            expect((yield* scheduler.start(input)).run.id).toBe(run.id);
            expect(requests.map((r) => r.title)).toEqual(["Task 0"]);
            yield* update(root, "completed");
            expect((yield* scheduler.get(control(run))).run?.nodes[id(0)]?.status).toBe("running");
            expect(reviews).toEqual([]);
            yield* capture(root);
            const pair = [yield* take(run), yield* take(run)];
            const left = pair.find((w) => w.request.title === "Task 1")!;
            const right = pair.find((w) => w.request.title === "Task 2")!;
            yield* complete(left, "1.txt");
            const next = yield* take(run);
            expect(next.request.title).toBe("Task 3");
            expect(yield* fs.readFileString(join(next.path, "1.txt"))).toBe("1.txt\n");
            yield* complete(next, "3.txt");
            yield* complete(right, "2.txt");
            const joinWorker = yield* take(run);
            for (const file of ["1.txt", "2.txt", "3.txt"])
              expect(yield* fs.readFileString(join(joinWorker.path, file))).toBe(`${file}\n`);
            yield* complete(joinWorker);
            const final = yield* wait(run, completed);
            expect(Object.values(final.nodes).every((n) => n.status === "passed")).toBe(true);
            expect((yield* scheduler.list({ projectId })).runs.map((r) => r.status)).toEqual([
              "completed",
            ]);
          }),
      ),
  );

  it.live("rejects drift and incomplete checks before persistence", () =>
    scenario([[]], ({ scheduler, config, requests }) =>
      Effect.gen(function* () {
        config.deny = true;
        expect(yield* Effect.isFailure(scheduler.start(input))).toBe(true);
        config.deny = false;
        config.drift = true;
        expect(yield* Effect.isFailure(scheduler.start(input))).toBe(true);
        expect((yield* scheduler.list({ projectId })).runs).toEqual([]);
        expect(requests).toEqual([]);
      }),
    ),
  );

  it.live("limits the frontier and rechecks policy before both review and the next worker", () =>
    scenario([[], []], ({ scheduler, config, requests, reviews, take, complete, wait }) =>
      Effect.gen(function* () {
        const { run } = yield* scheduler.start({ ...input, maxConcurrency: 1 });
        const worker = yield* take(run);
        expect(run.nodes[id(1)]?.status).toBe("pending");
        config.drift = true;
        yield* complete(worker);
        const failed = yield* wait(run, (r) => r.status === "failed");
        for (const node of Object.values(failed.nodes)) {
          expect(node.status).toBe("failed");
          expect(node.blockingReason).toContain("bindings or policy changed");
        }
        expect(requests.map((r) => r.title)).toEqual(["Task 0"]);
        expect(reviews).toEqual([]);
      }),
    ),
  );

  it.live("blocks descendants on an unowned file and retries the failed node in a new tree", () =>
    scenario([[], [0]], ({ scheduler, reviews, take, complete, wait }) =>
      Effect.gen(function* () {
        const { run } = yield* scheduler.start(input);
        const first = yield* take(run);
        yield* complete(first, "outside.txt");
        const failed = yield* wait(run, (r) => r.status === "failed");
        expect(failed.nodes[id(0)]?.diffViolations).toEqual(["outside.txt"]);
        expect(failed.nodes[id(1)]?.status).toBe("blocked");
        expect(reviews).toEqual([]);
        yield* scheduler.retryNode({ ...control(failed), planThreadId: id(0) });
        const retry = yield* take(run);
        expect(retry.path).not.toBe(first.path);
        yield* complete(retry);
        yield* complete(yield* take(run));
        expect((yield* wait(run, completed)).nodes[id(0)]?.attempt).toBe(1);
      }),
    ),
  );

  it.live("feeds verified review findings to a fix worker and reviews the resulting patch", () =>
    scenario([[]], ({ scheduler, config, reviews, take, complete, wait, fs, join }) =>
      Effect.gen(function* () {
        config.fixes = 1;
        const { run } = yield* scheduler.start(input);
        const worker = yield* take(run);
        yield* complete(worker, "0.txt");
        const fix = yield* take(run);
        expect(fix.path).toBe(worker.path);
        expect(fix.request.initialMessage?.text).toContain("failed check");
        expect(reviews[0]).toContain("0.txt");
        yield* fs.writeFileString(join(fix.path, "0.txt"), "fixed\n");
        yield* complete(fix);
        expect((yield* wait(run, completed)).nodes[id(0)]?.fixCyclesUsed).toBe(1);
        expect(reviews[1]).toContain("+fixed");
      }),
    ),
  );

  it.live("uses a fresh reviewer cycle when retrying a post-review failure", () =>
    scenario([[]], ({ scheduler, config, take, complete, wait }) =>
      Effect.gen(function* () {
        config.changeDuringReview = true;
        const { run } = yield* scheduler.start(input);
        yield* complete(yield* take(run), "0.txt");
        const failed = yield* wait(run, (r) => r.status === "failed");
        const first = failed.nodes[id(0)]!;
        expect(first.blockingReason).toContain("Worktree changed during review");
        config.changeDuringReview = false;
        yield* scheduler.retryNode({ ...control(failed), planThreadId: id(0) });
        yield* complete(yield* take(run));
        const passed = (yield* wait(run, completed)).nodes[id(0)]!;
        expect(passed.reviewerThreadId).not.toBe(first.reviewerThreadId);
        expect(passed.fixCyclesUsed).toBe(1);
      }),
    ),
  );

  it.live("stops after the second unsuccessful fix", () =>
    scenario([[]], ({ scheduler, config, requests, reviews, take, complete, wait }) =>
      Effect.gen(function* () {
        config.fixes = 3;
        const { run } = yield* scheduler.start(input);
        for (let i = 0; i < 3; i++) yield* complete(yield* take(run));
        const failed = yield* wait(run, (r) => r.status === "failed");
        expect(failed.nodes[id(0)]?.fixCyclesUsed).toBe(2);
        expect(failed.nodes[id(0)]?.blockingReason).toContain("Review blocked");
        expect(requests).toHaveLength(3);
        expect(reviews).toHaveLength(3);
        expect(
          yield* Effect.isFailure(scheduler.retryNode({ ...control(failed), planThreadId: id(0) })),
        ).toBe(true);
      }),
    ),
  );

  it.live("recovers an assembly and reattaches to the accepted worker without redispatch", () =>
    scenario([[]], ({ scheduler, config, admitting, restart, requests, take, complete, wait }) =>
      Effect.gen(function* () {
        config.holdAdmission = true;
        const { run } = yield* scheduler.start(input);
        yield* Deferred.await(admitting);
        expect((yield* scheduler.get(control(run))).run?.nodes[id(0)]?.status).toBe("assembling");
        config.holdAdmission = false;
        yield* restart;
        const worker = yield* take(run);
        const recovered = yield* restart;
        yield* recovered.recoverActiveRunsOnStartup();
        yield* complete(worker, "0.txt");
        const final = yield* wait(run, completed);
        expect(final.nodes[id(0)]?.runtimeThreadId).toBe(worker.turn.threadId);
        expect(requests).toHaveLength(1);
      }),
    ),
  );

  it.live("stops an unrestorable run without abandoning another accepted worker", () =>
    scenario([[]], ({ scheduler, take, complete, restart, forgetStart, wait, threads, requests }) =>
      Effect.gen(function* () {
        const { run: broken } = yield* scheduler.start(input);
        const orphan = yield* take(broken);
        const { run } = yield* scheduler.start({ ...input, requestId: "another" });
        const worker = yield* take(run);
        yield* forgetStart(broken);
        const recovered = yield* restart;
        expect((yield* recovered.get(control(broken))).run?.status).toBe("failed");
        expect((yield* threads.getThreadProjection(orphan.turn.threadId)).runs[0]?.status).toBe(
          "interrupted",
        );
        yield* complete(worker);
        expect((yield* wait(run, completed)).nodes[id(0)]?.runtimeThreadId).toBe(
          worker.turn.threadId,
        );
        expect(requests).toHaveLength(2);
      }),
    ),
  );

  it.live("persists failure on a rejected stop and settles that worker on restart", () =>
    scenario([[]], ({ scheduler, config, take, update, restart, wait, threads, requests }) =>
      Effect.gen(function* () {
        const { run } = yield* scheduler.start(input);
        const worker = yield* take(run);
        config.rejectStop = true;
        yield* update(
          {
            ...worker,
            turn: { ...worker.turn, providerInstanceId: ProviderInstanceId.make("drift") },
          },
          "running",
        );
        const failed = yield* wait(run, (r) => r.status === "failed");
        expect(failed.nodes[id(0)]?.blockingReason).toContain("Stop unconfirmed");
        expect(
          yield* Effect.isFailure(scheduler.retryNode({ ...control(failed), planThreadId: id(0) })),
        ).toBe(true);
        config.rejectStop = false;
        yield* restart;
        expect((yield* threads.getThreadProjection(worker.turn.threadId)).runs[0]?.status).toBe(
          "interrupted",
        );
        expect(requests).toHaveLength(1);
      }),
    ),
  );

  it.live("does not lose an assembly paused during live admission", () =>
    scenario([[]], ({ scheduler, config, admitting, release, requests, take, complete, wait }) =>
      Effect.gen(function* () {
        config.holdAdmission = true;
        const { run } = yield* scheduler.start(input);
        yield* Deferred.await(admitting);
        const current = (yield* scheduler.get(control(run))).run!;
        const { run: paused } = yield* scheduler.pause(control(current));
        yield* Deferred.succeed(release, undefined);
        expect(requests).toEqual([]);
        yield* scheduler.resume(control(paused));
        yield* complete(yield* take(run));
        yield* wait(run, completed);
        expect(requests).toHaveLength(1);
      }),
    ),
  );

  it.live("continues a compacted thread on its existing worktree", () =>
    scenario([[]], ({ scheduler, take, compact, complete, wait, update, capture }) =>
      Effect.gen(function* () {
        const { run } = yield* scheduler.start(input);
        const worker = yield* take(run);
        yield* compact(worker);
        yield* wait(run, (r) => r.nodes[id(0)]?.status === "handoff");
        yield* update(worker, "interrupted");
        yield* capture(worker);
        const continuation = yield* take(run);
        expect(continuation.path).toBe(worker.path);
        expect(continuation.turn.threadId).not.toBe(worker.turn.threadId);
        expect(continuation.request.initialMessage?.text).toContain("Handoff Manifest");
        yield* complete(continuation);
        expect((yield* wait(run, completed)).nodes[id(0)]?.handoffs[0]?.continuationIndex).toBe(1);
      }),
    ),
  );

  it.live("refuses to continue an interrupted handoff with a failed checkpoint", () =>
    scenario([[]], ({ scheduler, take, compact, update, capture, requests, wait }) =>
      Effect.gen(function* () {
        const { run } = yield* scheduler.start(input);
        const worker = yield* take(run);
        yield* compact(worker);
        yield* wait(run, (r) => r.nodes[id(0)]?.status === "handoff");
        yield* update(worker, "interrupted");
        yield* capture(worker, "error");
        const failed = yield* wait(run, (r) => r.status === "failed");
        expect(failed.nodes[id(0)]?.blockingReason).toContain("checkpoint unavailable");
        expect(requests).toHaveLength(1);
      }),
    ),
  );

  it.live("pauses after the active turn and resumes without launching another worker for it", () =>
    scenario([[], [0]], ({ scheduler, requests, take, complete, wait }) =>
      Effect.gen(function* () {
        const { run } = yield* scheduler.start(input);
        const first = yield* take(run);
        const current = (yield* scheduler.get(control(run))).run!;
        yield* scheduler.pause(control(current));
        yield* complete(first);
        const paused = yield* wait(run, (r) => r.nodes[id(0)]?.status === "verifying_diff");
        expect(paused.status).toBe("paused");
        expect(requests.map((r) => r.title)).toEqual(["Task 0"]);
        yield* scheduler.resume(control(paused));
        yield* complete(yield* take(run));
        yield* wait(run, completed);
        expect(requests.map((r) => r.title)).toEqual(["Task 0", "Task 1"]);
      }),
    ),
  );

  it.live("cancels the active and pending branches and rejects stale commands", () =>
    scenario([[], [0]], ({ scheduler, take, requests, threads }) =>
      Effect.gen(function* () {
        const { run } = yield* scheduler.start(input);
        const worker = yield* take(run);
        expect(yield* Effect.isFailure(scheduler.cancel(control(run)))).toBe(true);
        const current = (yield* scheduler.get(control(run))).run!;
        const { run: cancelled } = yield* scheduler.cancel(control(current));
        expect(cancelled.status).toBe("cancelled");
        expect(Object.values(cancelled.nodes).map((n) => n.status)).toEqual([
          "cancelled",
          "cancelled",
        ]);
        const stopped = yield* threads.getThreadProjection(worker.turn.threadId);
        expect(stopped.runs[0]?.status).toBe("interrupted");
        yield* scheduler.recoverActiveRunsOnStartup();
        expect(requests.map((r) => r.title)).toEqual(["Task 0"]);
      }),
    ),
  );
});
