import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type CompiledExecutionPlan,
  type CompiledThread,
  type ExecutionRun,
  ExecutionRunId,
  type ExecutionRunNodeState,
  type ExecutionRunsEventsInput,
  type ExecutionRunsEventsResult,
  type ExecutionRunsGetInput,
  type ExecutionRunsPauseInput,
  type ExecutionRunsRetryNodeInput,
  type ExecutionRunsStartInput,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  PlanId,
  type PlanThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { renderTask } from "../../../../packages/shared/src/executionPlan/compile.ts";
import {
  applyNodeFailureCascade,
  deriveRunStatus,
  resetNodeForRetry,
  selectNextDispatchableNodes,
} from "../../../../packages/shared/src/executionPlan/schedulerState.ts";
import { ExecutionPlanRouting } from "../executionPlans/Routing.ts";
import { digest } from "../orchestration-v2/CoreLedger.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ExecutionPlansRepository } from "../persistence/ExecutionPlans.ts";
import { ExecutionRunConflict, ExecutionRunsRepository } from "../persistence/ExecutionRuns.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { assembleBaseRef, commitShaPattern, executionGit } from "./BaseRefAssembler.ts";
import {
  buildContinuationTaskPrompt,
  evaluateContextPressure,
  parseAndValidateHandoffManifest,
} from "./ContextWatchdog.ts";
import { verifyOwnedDiff } from "./OwnedDiffVerifier.ts";
import { ReviewCoordinator, type ReviewRuntime } from "./ReviewCoordinator.ts";

type Key = ExecutionRunsGetInput;
type Node = ExecutionRunNodeState;
type Job = Key & { plan: CompiledExecutionPlan; repoRoot: string; rootSha: string };
type Update = Pick<ExecutionRun, "nodes" | "status"> & { stopPending?: boolean };
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const keyOf = ({ projectId, id }: ExecutionRun): Key => ({ projectId, runId: id });
const worktree = (baseRef: string) =>
  ({ type: "worktree", baseRef, startFromOrigin: false }) as const;
const terminal = (status: ExecutionRun["status"]) => status !== "running" && status !== "paused";
const active = (node: Node) =>
  !["pending", "blocked", "passed", "failed", "cancelled"].includes(node.status);
const finished = (run: OrchestrationV2Run) =>
  ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(run.status);
class SchedulerError extends Schema.TaggedError<
  SchedulerError,
  { readonly brand: unique symbol }
>()("ExecutionRunSchedulerError", { message: Schema.String }) {}
const failure = (message: string) => Effect.fail(new SchedulerError({ message }));
const encodeFindings = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const command = (id: ThreadId) => CommandId.make(`execution:${id}`);
const message = (id: ThreadId) => MessageId.make(`execution:${id}:task`);

// A dirty worktree is not a dependency ref. Materialize the exact verified patch in a
// private index, leaving the worker's HEAD, index and working files alone.
const reviewedCommit = Effect.fn("ExecutionRun.reviewedCommit")(
  function* (cwd: string, base: string, head: string, patch: string) {
    const git = executionGit(cwd);
    yield* git(["merge-base", "--is-ancestor", base, head]);
    const diff = (sha: string) =>
      git([
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
        "--no-renames",
        "--binary",
        base,
        sha,
        "--",
      ]);
    if ((yield* diff(head)) === patch) return head;
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-reviewed-" });
    const env = { GIT_INDEX_FILE: `${dir}/index` };
    yield* git(["read-tree", base], { env });
    if (patch) {
      yield* fs.writeFileString(`${dir}/patch`, patch);
      yield* git(["apply", "--cached", "--whitespace=nowarn", `${dir}/patch`], { env });
    }
    const tree = (yield* git(["write-tree"], { env })).trim();
    const sha = (yield* git([
      "commit-tree",
      tree,
      "-p",
      head,
      "-m",
      "Snapshot execution worktree",
    ])).trim();
    if ((yield* diff(sha)) !== patch)
      return yield* failure("Review snapshot differs from owned diff.");
    return sha;
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

function testOutput(projection: OrchestrationV2ThreadProjection, run: OrchestrationV2Run) {
  const output: string[] = [];
  for (const item of projection.turnItems) {
    if (item.runId !== run.id || item.type !== "command_execution") continue;
    if (!/\b(test|vitest|jest|pytest|check|typecheck|tsc|lint)\b/u.test(item.input)) continue;
    output.push(`${item.input} [${item.exitCode ?? item.status}]\n${item.output ?? ""}`);
  }
  return output.join("\n");
}

// The integration layer supplies the same isolated launcher used by delegated reviews.
export class ExecutionRunReviewRuntime extends Context.Service<
  ExecutionRunReviewRuntime,
  ReviewRuntime<Error>
>()("t3/executionRuns/SchedulerService/ExecutionRunReviewRuntime") {}

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const sql = yield* SqlClient.SqlClient;
  const runs = yield* ExecutionRunsRepository;
  const plans = yield* ExecutionPlansRepository;
  const projects = yield* ProjectService;
  const routing = yield* ExecutionPlanRouting;
  const launcher = yield* ThreadLaunchService;
  const threads = yield* OrchestratorV2;
  const runtime = yield* ExecutionRunReviewRuntime;
  const core = yield* (yield* EventSinkV2).core;
  const coordinator = new ReviewCoordinator(sql, core, runtime);
  const changes = yield* PubSub.unbounded<ExecutionRunId>();
  const writes = yield* Semaphore.make(1);
  const jobs = new Map<ExecutionRunId, Map<string, Fiber.Fiber<void, unknown>>>();

  const requireRun = Effect.fnUntraced(function* (key: Key) {
    const run = yield* runs.getRun(key);
    if (!run) return yield* new ExecutionRunConflict({ reason: "runId" });
    return run;
  });
  const check = Effect.fnUntraced(function* (
    plan: CompiledExecutionPlan,
    selected: readonly CompiledThread[] = plan.threads,
  ) {
    const { rolesRevision } = yield* plans.getRoleDefaults(plan.projectId);
    if (rolesRevision !== plan.rolesRevision)
      return yield* failure("Execution plan roles changed.");
    const bindings = selected.map(({ id, run, review }) => ({ threadId: id, run, review }));
    const result = yield* routing.checkBindings(plan.projectId, bindings);
    if (
      result.policySnapshot !== plan.policySnapshot ||
      result.diagnostics.length ||
      !NodeUtil.isDeepStrictEqual(bindings, result.results)
    ) {
      return yield* failure(
        result.diagnostics[0]?.message ?? "Execution plan bindings or policy changed.",
      );
    }
  });
  const load = Effect.fnUntraced(function* ({
    projectId,
    preparedPlanId,
  }: Pick<ExecutionRun, "projectId" | "preparedPlanId">) {
    const prepared = yield* plans.getPrepared({ projectId, planId: PlanId.make(preparedPlanId) });
    const project = yield* projects.getById(projectId);
    if (!prepared || prepared.compiled.projectId !== projectId || Option.isNone(project)) {
      return yield* failure("Prepared plan or project unavailable.");
    }
    return { plan: prepared.compiled, repoRoot: project.value.workspaceRoot };
  });
  const restore = Effect.fnUntraced(function* (run: ExecutionRun) {
    const key = keyOf(run);
    const context = yield* load(run);
    const [start] = yield* sql<{ sha: string }>`
      SELECT json_extract(payload_json, '$.rootSha') AS sha FROM execution_run_events
      WHERE run_id = ${run.id} AND type = 'run.started' ORDER BY seq LIMIT 1`;
    if (
      !start ||
      !commitShaPattern.test(start.sha) ||
      context.plan.environmentId !== run.environmentId
    ) {
      return yield* failure("Missing or mismatched execution plan base.");
    }
    return { ...key, ...context, rootSha: start.sha };
  });

  // Serialize just the SQLite read/modify/write and local fiber registration. No Git,
  // provider call or wait for a worker holds this lock or a database transaction.
  const locked = <A, E>(effect: Effect.Effect<A, E>) =>
    writes.withPermits(1)(Effect.uninterruptible(effect));
  const save = Effect.fnUntraced(function* (run: ExecutionRun, update: Update) {
    const key = keyOf(run);
    const updatedAt = yield* now;
    const status = deriveRunStatus({ ...update, maxConcurrency: run.maxConcurrency });
    const completedAt = terminal(status) ? updatedAt : null;
    let revision = run.revision;
    for (const node of Object.values(update.nodes)) {
      if (node === run.nodes[node.planThreadId]) continue;
      ({ revision } = yield* runs.updateNodeState({ ...key, node, updatedAt }));
    }
    if (update.stopPending) {
      yield* runs.appendEvent({
        ...key,
        type: "run.stop_pending",
        payload: null,
        createdAt: updatedAt,
      });
    }
    if (status !== run.status) {
      ({ revision } = yield* runs.updateRunStatusCas({
        ...key,
        expectedRevision: revision,
        status,
        updatedAt,
        completedAt,
      }));
      yield* runs.appendEvent({
        ...key,
        type: "run.updated",
        payload: { status, revision },
        createdAt: updatedAt,
      });
    }
    return revision === run.revision
      ? run
      : { ...run, nodes: update.nodes, status, revision, completedAt, updatedAt };
  });

  const transition = Effect.fnUntraced(function* (
    key: Key,
    update: (run: ExecutionRun) => Effect.Effect<Update, ExecutionRunConflict | SchedulerError>,
    dispatch?: Job,
    recover = false,
  ) {
    const { run, ready } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* requireRun(key);
        const next = yield* update(current);
        const ready = dispatch
          ? selectNextDispatchableNodes(dispatch.plan, { ...current, ...next })
          : [];
        if (!ready.length) return { run: yield* save(current, next), ready };
        const nodes = { ...next.nodes };
        const startedAt = yield* now;
        for (const id of ready) nodes[id] = { ...nodes[id]!, status: "assembling", startedAt };
        return { run: yield* save(current, { ...next, nodes }), ready };
      }),
    );
    if (dispatch) {
      const nodes = recover
        ? Object.values(run.nodes).filter(active)
        : ready.map((id) => run.nodes[id]!);
      for (const node of nodes) yield* spawn(dispatch, node);
    }
    yield* PubSub.publish(changes, run.id);
    return run;
  }, locked);

  const patch = Effect.fnUntraced(function* (
    job: Job,
    node: Node,
    fields: Partial<Node>,
    next?: "dispatch" | "await_stop",
  ) {
    const id = node.planThreadId;
    const run = yield* transition(
      job,
      (current) => {
        const previous = current.nodes[id]!;
        if (terminal(current.status) || !active(previous) || previous.attempt !== node.attempt) {
          return Effect.interrupt;
        }
        const nodes = { ...current.nodes, [id]: { ...previous, ...fields } };
        return Effect.succeed({
          status: next === "await_stop" ? "paused" : current.status,
          stopPending: next === "await_stop",
          nodes: fields.status === "failed" ? applyNodeFailureCascade(job.plan, nodes, id) : nodes,
        });
      },
      next === "dispatch" ? job : undefined,
    );
    return run.nodes[id]!;
  });

  // The intent and pause/cancel checks must linearize together. After a successful
  // reservation cancel can always find the identity, even before the dispatch ack.
  const admit = Effect.fnUntraced(function* (
    job: Job,
    thread: CompiledThread,
    node: Node,
    intent: Partial<Node>,
  ) {
    const subscription = yield* PubSub.subscribe(changes);
    while (true) {
      const run = yield* requireRun(job);
      if (terminal(run.status)) return yield* Effect.interrupt;
      if (run.status === "running") {
        yield* check(job.plan, [thread]);
        const reserved = yield* transition(job, (current) => {
          const previous = current.nodes[thread.id]!;
          if (current.status === "paused") return Effect.succeed(current);
          if (
            current.status !== "running" ||
            previous.attempt !== node.attempt ||
            !active(previous)
          ) {
            return Effect.interrupt;
          }
          return Effect.succeed({
            status: current.status,
            nodes: { ...current.nodes, [thread.id]: { ...previous, ...intent } },
          });
        });
        if (reserved.status === "running") return reserved.nodes[thread.id]!;
      }
      while ((yield* PubSub.take(subscription)) !== job.runId) continue;
    }
  }, Effect.scoped);

  // A terminal write can beat a stop, interrupt or warning. Only that same turn
  // settling makes a rejected command safe to ignore.
  const unlessFinished = <E>(turn: OrchestrationV2Run, effect: Effect.Effect<unknown, E>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const latest = yield* threads.getThreadRecords(turn.threadId, ["runs"], {
            runIds: [turn.id],
          });
          if (!latest.runs.some((r) => r.id === turn.id && finished(r)))
            return yield* Effect.fail(error);
        }),
      ),
    );

  const stop = Effect.fnUntraced(function* (threadId: ThreadId, reviewer = false) {
    const shell = yield* threads.getThreadShell(threadId);
    if (!shell) return;
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    const { runs: turns } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const turn = turns.find((r) =>
      reviewer ? r.ordinal === 1 : r.userMessageId === message(threadId),
    );
    if (!turn || finished(turn)) return;
    yield* unlessFinished(
      turn,
      threads.dispatch({
        type: "thread.stop",
        threadId,
        expectedRunId: turn.id,
        stopDelegatedTasks: true,
        commandId: CommandId.make(`execution:stop:${threadId}:${turn.id}`),
      }),
    );
    const stopped = yield* threads
      .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" && event.payload.id === turn.id && finished(event.payload),
        ),
        Stream.runHead,
        Effect.timeout("30 seconds"),
      );
    if (Option.isNone(stopped)) return yield* failure("Worker stopped without a terminal event.");
  });

  const stopNodes = Effect.fnUntraced(function* (nodes: readonly Node[]) {
    const stops = [];
    for (const node of nodes) {
      if (node.runtimeThreadId) stops.push(stop(node.runtimeThreadId));
      if (node.reviewerThreadId) stops.push(stop(node.reviewerThreadId, true));
    }
    const results = yield* Effect.all(stops, { mode: "result", concurrency: 4 });
    for (const result of results) if (Result.isFailure(result)) return yield* result.failure;
  });

  const awaitWorker = Effect.fn("ExecutionRun.awaitWorker")(function* (job: Job, initial: Node) {
    let node = initial;
    const threadId = node.runtimeThreadId!;
    // Subscribe from BEFORE the snapshot. The launch receipt only acknowledges dispatch;
    // the worktree, final run status and root checkpoint can arrive in separate writes.
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    const snapshot = yield* threads.getThreadProjection(threadId);
    const accepted = snapshot.runs.find((r) => r.userMessageId === message(threadId));
    const thread = job.plan.threads.find((t) => t.id === node.planThreadId)!;
    const matchesBinding = (turn: OrchestrationV2Run) =>
      turn.providerInstanceId === thread.run.selection.instanceId &&
      modelSelectionsEqual(turn.modelSelection, thread.run.selection);
    if (!accepted || snapshot.thread.projectId !== job.projectId || !matchesBinding(accepted)) {
      return yield* failure("Worker receipt does not match the execution plan.");
    }
    let run = accepted;
    const matchesCheckpoint = (c: OrchestrationV2ThreadProjection["checkpoints"][number]) =>
      c.runId === run.id &&
      c.nodeId === run.rootNodeId &&
      (!run.checkpointId || c.id === run.checkpointId);
    let tokens = 0;
    let compaction = snapshot.turnItems.some(
      (item) => item.runId === run.id && item.type === "compaction",
    );
    let warned = false;
    let interruptRequested = false;
    const observe = (
      usage:
        | { usedTokens: number; autoCompactThreshold?: number | null | undefined }
        | null
        | undefined,
    ) => {
      if (!usage) return;
      tokens = Math.max(tokens, usage.usedTokens);
      if (usage.autoCompactThreshold && usage.usedTokens >= usage.autoCompactThreshold)
        compaction = true;
    };
    for (const pt of snapshot.providerThreads)
      if (pt.id === run.providerThreadId) observe(pt.contextUsage);
    for (const turn of snapshot.providerTurns)
      if (turn.nodeId === run.rootNodeId) observe(turn.tokenUsage);
    const evaluate = Effect.fnUntraced(function* () {
      if (!matchesBinding(run)) return yield* failure("Worker binding changed during execution.");
      const pressure = evaluateContextPressure({
        tokensUsed: tokens,
        compactionWarning: compaction,
        budget: job.plan.budget,
        continuationsUsed: node.handoffs.length,
      });
      if (pressure.action === "fail_budget_exhausted") return yield* failure(pressure.reason!);
      if (pressure.action === "bailout_handoff" || node.status === "handoff") {
        if (node.status !== "handoff") {
          node = yield* patch(job, node, {
            status: "handoff",
            peakTokensObserved: Math.max(tokens, node.peakTokensObserved),
          });
        }
        if (!finished(run) && !interruptRequested) {
          interruptRequested = true;
          yield* unlessFinished(
            run,
            threads.dispatch({
              type: "run.interrupt",
              threadId,
              runId: run.id,
              reason: pressure.reason,
              commandId: CommandId.make(`execution:handoff:${threadId}`),
            }),
          );
        }
      } else if (pressure.action === "warn_wrap_up" && !warned && run.status === "running") {
        warned = true;
        yield* unlessFinished(
          run,
          threads.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make(`execution:warn:${threadId}`),
            messageId: MessageId.make(`execution:warn:${threadId}`),
            attachments: [],
            createdBy: "system",
            creationSource: "server",
            dispatchMode: { type: "steer_active", targetRunId: run.id },
            text: `Wrap up now. Return a JSON handoff manifest for ${thread.id}, continuation ${node.handoffs.length + 1}.`,
          }),
        );
      }
      if (!finished(run)) return false;
      if (run.status === "interrupted" && node.status === "handoff") return true;
      if (run.status !== "completed") return yield* failure(`Worker ${run.status}.`);
      return true;
    });
    if (!(yield* evaluate())) {
      const done = yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
        Stream.mapEffect(({ event }) => {
          if (event.type === "run.updated" && event.payload.id === run.id) run = event.payload;
          else if (
            event.type === "provider-thread.updated" &&
            event.payload.id === run.providerThreadId
          )
            observe(event.payload.contextUsage);
          else if (
            event.type === "provider-turn.updated" &&
            event.payload.nodeId === run.rootNodeId
          )
            observe(event.payload.tokenUsage);
          else if (
            event.type === "turn-item.updated" &&
            event.payload.runId === run.id &&
            event.payload.type === "compaction"
          )
            compaction = true;
          else return Effect.succeed(false);
          return evaluate();
        }),
        Stream.filter(Boolean),
        Stream.runHead,
      );
      if (Option.isNone(done)) return yield* failure("Worker event stream closed.");
    }
    // A provider can finish before the checkpoint outbox drains. Bound only this
    // second wait, not the worker turn, and include captures racing the snapshot.
    const beforeCapture = yield* threads.getThreadEventSequence(threadId);
    const projection = yield* threads.getThreadProjection(threadId);
    const actual = projection.runs.find((r) => r.id === run.id);
    if (!actual || actual.status !== run.status || !matchesBinding(actual)) {
      return yield* failure("Worker run changed before verification.");
    }
    // A handoff reuses the worktree. Even an interrupted turn must finish capture
    // before another worker can touch it.
    run = actual;
    const captured =
      projection.checkpoints.find(matchesCheckpoint) ??
      (yield* threads
        .streamStoredEventsFrom({
          threadId,
          afterSequence: beforeCapture,
          eventType: "checkpoint.captured",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "checkpoint.captured" && matchesCheckpoint(event.payload)
              ? Result.succeed(event.payload)
              : Result.fail(undefined),
          ),
          Stream.runHead,
          Effect.timeout("2 minutes"),
          Effect.map(Option.getOrUndefined),
        ));
    if (captured?.status !== "ready") return yield* failure("Worker checkpoint unavailable.");
    const worktreePath = projection.thread.worktreePath;
    if (!worktreePath || (node.worktreePath && worktreePath !== node.worktreePath)) {
      return yield* failure("Worker worktree missing or changed.");
    }
    node = yield* patch(job, node, {
      status: node.status === "handoff" ? "handoff" : "verifying_diff",
      worktreePath,
      peakTokensObserved: Math.max(tokens, node.peakTokensObserved),
    });
    return { node, projection, run, worktreePath };
  });

  const drive = Effect.fn("ExecutionRun.drive")(function* (job: Job, initial: Node) {
    const { plan, projectId, runId } = job;
    const thread = plan.threads.find((t) => t.id === initial.planThreadId)!;
    let node = initial;
    if (node.status === "reviewing")
      return yield* failure("Review interrupted by restart; retry required.");
    if (node.status === "assembling" && !node.baseRefSha) {
      const current = yield* requireRun(job);
      const parents = plan.edges.filter(({ to }) => to === thread.id);
      const assembled = yield* assembleBaseRef({
        repoRoot: job.repoRoot,
        rootBaseRef: job.rootSha,
        runId,
        planThreadId: thread.id,
        predecessorShas: parents.map(({ from }) => current.nodes[from]!.headCommitSha!),
      });
      if (!assembled.ok)
        return yield* failure([assembled.message, ...assembled.conflictFiles].join(" "));
      node = yield* patch(job, node, { baseRefSha: assembled.commitSha });
    }
    const baseSha = node.baseRefSha;
    if (!baseSha) return yield* failure("Missing worker base.");
    const launch = Effect.fnUntraced(function* (text: string, fields: Partial<Node> = {}) {
      const threadId = ThreadId.make(yield* randomUuidV4);
      node = yield* admit(job, thread, node, {
        ...fields,
        status: fields.status ?? "running",
        runtimeThreadId: threadId,
        headCommitSha: null,
        reviewerThreadId: null,
      });
      const result = yield* launcher.launch({
        projectId,
        threadId,
        commandId: command(threadId),
        title: thread.title,
        modelSelection: thread.run.selection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "system",
        creationSource: "server",
        workspaceStrategy: node.worktreePath
          ? { type: "existing_worktree", worktreePath: node.worktreePath }
          : worktree(baseSha),
        initialMessage: { text, attachments: [], messageId: message(threadId) },
      });
      if (result.threadId !== threadId) return yield* failure("Unexpected worker identity.");
    });
    if (node.runtimeThreadId) {
      const threadId = node.runtimeThreadId;
      const { runs: turns } = yield* threads.getThreadRecords(threadId, ["runs"]);
      const turn = turns.find((r) => r.userMessageId === message(threadId));
      if (
        !turn ||
        turn.providerInstanceId !== thread.run.selection.instanceId ||
        !modelSelectionsEqual(turn.modelSelection, thread.run.selection)
      ) {
        return yield* failure("Worker missing or changed after restart; retry required.");
      }
      if (turn.status === "preparing") {
        yield* check(plan, [thread]);
        yield* launcher.prepareRun({ threadId, runId: turn.id, commandId: command(threadId) });
      }
    } else if (node.status === "assembling") {
      yield* launch(renderTask(thread, plan.budget));
    } else return yield* failure("Worker identity unavailable after restart.");

    while (true) {
      const result = yield* awaitWorker(job, node);
      node = result.node;
      const { projection, run, worktreePath } = result;
      const git = executionGit(worktreePath);
      const headSha = (yield* git(["rev-parse", "--verify", "HEAD"]).pipe(
        Effect.provide(NodeServices.layer),
      )).trim();
      const verify = verifyOwnedDiff({
        worktreePath,
        baseSha,
        headSha,
        ownedFiles: thread.ownedFiles,
      });
      const diff = yield* verify;
      if (!diff.ok) {
        yield* patch(job, node, { diffViolations: diff.violations });
        return yield* failure("Worker exceeded owned diff scope.");
      }
      if (node.status === "handoff") {
        const last = projection.messages.findLast(
          (m) => m.runId === run.id && m.role === "assistant" && !m.streaming,
        );
        const handoff = parseAndValidateHandoffManifest(
          last?.text,
          thread.id,
          node.handoffs.length + 1,
        );
        const manifest = handoff.ok ? handoff.manifest : handoff.fallbackManifest;
        yield* launch(
          buildContinuationTaskPrompt({ ...thread, worktreePath }, manifest, plan.budget),
          {
            handoffs: [...node.handoffs, manifest],
          },
        );
        continue;
      }
      const sha = yield* reviewedCommit(worktreePath, baseSha, headSha, diff.diffText);
      // Same idempotency key as ReviewCoordinator, persisted before its uninterruptible claim.
      const reviewerThreadId = derive.delegatedTaskThread({
        commandId: CommandId.make(`review:${digest([runId, thread.id, node.fixCyclesUsed])}`),
      });
      node = yield* admit(job, thread, node, {
        status: "reviewing",
        headCommitSha: sha,
        reviewerThreadId,
      });
      const review = yield* coordinator
        .dispatchIsolatedReview({
          runId,
          parentThreadId: node.runtimeThreadId!,
          projectId,
          thread,
          node,
          evidence: {
            acceptance: thread.prompt,
            ownedDiff: diff.diffText,
            testOutput: testOutput(projection, run),
          },
        })
        .pipe(Effect.provide(NodeServices.layer));
      if (
        !review ||
        review.reviewerThreadId !== reviewerThreadId ||
        review.decision === "blocked_handoff"
      ) {
        return yield* failure("Review blocked; handoff required.");
      }
      if (review.decision === "fix") {
        const findings = yield* encodeFindings(review.findings);
        yield* launch(
          `${renderTask(thread, plan.budget)}\n\nFix these verified findings and rerun the targeted checks:\n${findings}`,
          {
            status: "fixing",
            fixCyclesUsed: node.fixCyclesUsed + 1,
          },
        );
        continue;
      }
      const final = yield* verify;
      if (!final.ok || final.diffText !== diff.diffText)
        return yield* failure("Worktree changed during review.");
      yield* git([
        "update-ref",
        "--no-deref",
        `refs/canicode/exec-runs/${runId}/passed/${thread.id}`,
        sha,
      ]).pipe(Effect.provide(NodeServices.layer));
      yield* patch(job, node, { status: "passed", completedAt: yield* now }, "dispatch");
      return;
    }
  });

  const spawn = Effect.fn("ExecutionRun.spawn")(function* (
    job: Job,
    node: Node,
  ): Effect.fn.Return<void> {
    const workers = jobs.get(job.runId) ?? new Map();
    const id = node.planThreadId;
    const attemptKey = `${id}:${node.attempt}`;
    if (workers.has(attemptKey)) return;
    jobs.set(job.runId, workers);
    const fiber = yield* drive(job, node).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return;
          const current = (yield* requireRun(job)).nodes[id]!;
          const stopped = yield* Effect.result(stopNodes([current]));
          const detail = Result.isFailure(stopped)
            ? `Stop unconfirmed: ${String(stopped.failure)}; `
            : "";
          yield* patch(
            job,
            node,
            {
              status: "failed",
              completedAt: yield* now,
              blockingReason: (detail + Cause.pretty(cause).split("\n")[0]).slice(0, 2048),
            },
            Result.isFailure(stopped) ? "await_stop" : "dispatch",
          );
        }),
      ),
      Effect.tapCause((cause) => Effect.logError("Execution run transition failed", cause)),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    workers.set(attemptKey, fiber);
    fiber.addObserver(() => {
      workers.delete(attemptKey);
      if (!workers.size) jobs.delete(job.runId);
    });
  });

  const start = Effect.fn("ExecutionRun.start")(function* (input: ExecutionRunsStartInput) {
    const { projectId, requestId, preparedPlanId, baseBranchRef, maxConcurrency } = input;
    const { plan, repoRoot } = yield* load(input);
    if (
      input.expectedRolesRevision !== plan.rolesRevision ||
      input.expectedPolicySnapshot !== plan.policySnapshot
    ) {
      return yield* failure("Prepared plan resolution changed.");
    }
    yield* check(plan);
    yield* launcher.checkWorktreeBase({ projectId, workspaceStrategy: worktree(baseBranchRef) });
    const runId = ExecutionRunId.make(yield* randomUuidV4);
    const root = yield* assembleBaseRef({
      repoRoot,
      rootBaseRef: baseBranchRef,
      predecessorShas: [],
      runId,
      planThreadId: plan.threads[0]!.id,
    });
    if (!root.ok) return yield* failure(root.message);
    const createdAt = yield* now;
    const create = sql.withTransaction(
      Effect.gen(function* () {
        const created = yield* runs.createRunIdempotent({
          projectId,
          requestId,
          preparedPlanId,
          baseBranchRef,
          maxConcurrency,
          runId,
          createdAt,
          environmentId: plan.environmentId,
          requestHash: digest([preparedPlanId, baseBranchRef, maxConcurrency]),
          planThreadIds: plan.threads.map((t) => t.id),
        });
        if (created.id === runId)
          yield* runs.appendEvent({
            projectId,
            runId,
            type: "run.started",
            payload: { rootSha: root.commitSha },
            createdAt,
          });
        return created;
      }),
    );
    const job = { projectId, runId, plan, repoRoot, rootSha: root.commitSha };
    return yield* create.pipe(
      Effect.filterOrElse(
        (run) => run.id !== runId,
        () => transition(job, Effect.succeed, job),
      ),
      Effect.map((run) => ({ run })),
      Effect.uninterruptible,
    );
  });

  // An unconfirmed stop must survive restart and must not free a concurrency
  // slot to a replacement worker. Keep the failed node's IDs until cleanup.
  const pendingStop = sql`EXISTS (
    SELECT 1 FROM execution_run_events p
    WHERE p.run_id = execution_runs.run_id AND p.type = 'run.stop_pending'
      AND NOT EXISTS (SELECT 1 FROM execution_run_events s
        WHERE s.run_id = p.run_id AND s.type = 'run.stop_confirmed' AND s.seq > p.seq)
  )`;
  const settleStops = Effect.fnUntraced(function* (run: ExecutionRun) {
    const key = keyOf(run);
    if (run.status === "cancelled") {
      yield* Fiber.interruptAll([...(jobs.get(run.id)?.values() ?? [])]);
    } else {
      const pending =
        yield* sql`SELECT 1 FROM execution_runs WHERE run_id = ${run.id} AND ${pendingStop}`;
      if (!pending.length) return;
    }
    yield* stopNodes(
      Object.values(run.nodes).filter((n) => n.status === "cancelled" || n.status === "failed"),
    );
    yield* locked(
      Effect.gen(function* () {
        if ((yield* requireRun(key)).revision !== run.revision) return;
        yield* runs.appendEvent({
          ...key,
          type: run.status === "cancelled" ? "run.stopped" : "run.stop_confirmed",
          payload: null,
          createdAt: yield* now,
        });
      }),
    );
  });

  const control = Effect.fnUntraced(function* (
    input: ExecutionRunsPauseInput,
    action: "pause" | "resume" | "cancel" | "retry",
    id?: PlanThreadId,
  ) {
    let job: Job | undefined;
    if (action === "resume" || action === "retry") {
      const current = yield* requireRun(input);
      if (current.revision !== input.expectedRevision)
        return yield* new ExecutionRunConflict({ reason: "revision" });
      if (current.status === "cancelled") return yield* failure("Run is cancelled.");
      yield* settleStops(current);
      job = yield* restore(current);
      yield* check(job.plan);
    }
    const completedAt = yield* now;
    const run = yield* transition(
      input,
      (current) => {
        if (current.revision !== input.expectedRevision)
          return Effect.fail(new ExecutionRunConflict({ reason: "revision" }));
        if (action === "retry" && job && id) {
          const reset = resetNodeForRetry(job.plan, current.nodes, id);
          if (!reset.ok) return failure(reset.reason);
          // ReviewCoordinator permits one fresh pass per run/node/fix cycle.
          // A retry after review consumes the next cycle, never another pass
          // under the old identity or a fresh two-fix budget.
          const previous = current.nodes[id]!;
          const fixCyclesUsed = previous.fixCyclesUsed + (previous.reviewerThreadId ? 1 : 0);
          if (fixCyclesUsed > job.plan.reviewPolicy.maxFixCycles)
            return failure("Review cycles exhausted; handoff required.");
          reset.nodes[id] = { ...reset.nodes[id]!, fixCyclesUsed };
          return Effect.succeed({
            status: current.status === "paused" ? "paused" : "running",
            nodes: reset.nodes,
          } as const);
        }
        if (terminal(current.status)) return failure("Run is terminal.");
        if (action === "cancel") {
          const nodes = { ...current.nodes };
          for (const node of Object.values(nodes)) {
            if (node.status === "passed" || node.status === "failed") continue;
            nodes[node.planThreadId] = { ...node, status: "cancelled", completedAt };
          }
          return Effect.succeed({ status: "cancelled", nodes } as const);
        }
        return Effect.succeed({
          status: action === "pause" ? "paused" : "running",
          nodes: current.nodes,
        } as const);
      },
      job,
    );
    if (action === "cancel") yield* settleStops(run);
    return { run };
  });

  const subscribeEvents = (input: ExecutionRunsEventsInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        let revision = input.afterRevision ?? -1;
        let previous: ExecutionRun["nodes"] | undefined;
        return Stream.fromEffectRepeat(
          Effect.gen(function* () {
            while (true) {
              const { nodes, ...run } = yield* requireRun(input);
              if (run.revision > revision) {
                const changedNodes: Record<PlanThreadId, Node> = {};
                for (const node of Object.values(nodes)) {
                  if (!NodeUtil.isDeepStrictEqual(previous?.[node.planThreadId], node))
                    changedNodes[node.planThreadId] = node;
                }
                revision = run.revision;
                previous = nodes;
                return {
                  run: { ...run, nodeCount: Object.keys(nodes).length },
                  changedNodes,
                } satisfies ExecutionRunsEventsResult;
              }
              while ((yield* PubSub.take(subscription)) !== input.runId) continue;
            }
          }),
        );
      }),
    );

  const recover = Effect.fnUntraced(function* (key: Key) {
    const run = yield* requireRun(key);
    if (terminal(run.status)) return yield* settleStops(run);
    const restored = yield* Effect.result(restore(run));
    if (Result.isFailure(restored)) {
      // Missing immutable input is not permission to rebuild from today's branch.
      // Preserve the thread IDs so cleanup remains possible even without the plan.
      const completedAt = yield* now;
      const reason = `Cannot restore run: ${String(restored.failure)}`.slice(0, 2048);
      const failed = yield* transition(key, (current) => {
        if (terminal(current.status)) return Effect.succeed(current);
        const nodes = { ...current.nodes };
        for (const node of Object.values(nodes)) {
          if (node.status === "passed" || node.status === "failed") continue;
          nodes[node.planThreadId] = {
            ...node,
            status: "failed",
            blockingReason: reason,
            completedAt,
          };
        }
        return Effect.succeed({ nodes, status: "failed", stopPending: true } as const);
      });
      return yield* settleStops(failed);
    }
    const current = yield* transition(key, Effect.succeed, restored.success, true);
    if (current.status === "paused") yield* settleStops(current);
  });

  const recoverActiveRunsOnStartup = Effect.fn("ExecutionRun.recoverActiveRunsOnStartup")(
    function* () {
      const activeRuns = yield* sql<Key>`SELECT project_id AS projectId, run_id AS runId
      FROM execution_runs WHERE status IN ('running', 'paused') OR (
        status = 'cancelled' AND NOT EXISTS (SELECT 1 FROM execution_run_events e
          WHERE e.run_id = execution_runs.run_id AND e.type = 'run.stopped')
      ) OR (status = 'failed' AND ${pendingStop})`;
      for (const key of activeRuns) {
        yield* recover(key).pipe(
          Effect.catch((error) =>
            Effect.logError("Execution run recovery failed", key.runId, error),
          ),
        );
      }
    },
  );

  return {
    start,
    get: (input: Key) => Effect.map(runs.getRun(input), (run) => ({ run })),
    list: runs.listRuns,
    pause: (input: ExecutionRunsPauseInput) => control(input, "pause"),
    resume: (input: ExecutionRunsPauseInput) => control(input, "resume"),
    cancel: (input: ExecutionRunsPauseInput) =>
      control(input, "cancel").pipe(Effect.uninterruptible),
    retryNode: (input: ExecutionRunsRetryNodeInput) => control(input, "retry", input.planThreadId),
    subscribeEvents,
    recoverActiveRunsOnStartup,
  };
});

export class ExecutionRunSchedulerService extends Context.Service<
  ExecutionRunSchedulerService,
  Effect.Success<typeof make>
>()("t3/executionRuns/SchedulerService/ExecutionRunSchedulerService") {}

export const layer = Layer.effect(ExecutionRunSchedulerService, make);
