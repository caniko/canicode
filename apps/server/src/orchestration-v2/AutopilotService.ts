import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Path from "effect/Path";
import {
  AutopilotError,
  autopilotUnavailable,
  isAutopilotOwner,
  type AutopilotReviewCommand,
  type AutopilotReviewUpdate,
  AutopilotStart,
  CommandId,
  MessageId,
  isDelegatedAppThread,
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type AutopilotControl,
  type AutopilotMember,
  type AutopilotSnapshot,
  type AutopilotSuggestion,
  type ServerSettings,
  type SettlementAdvice,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerActivity from "../background/ServerActivity.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as Review from "./AutopilotReview.ts";
import {
  autopilotOutputSchema,
  autopilotPrompt,
  deadlineMillis,
  decideCheckpoint,
  occupied,
} from "./Autopilot.ts";
import * as Store from "./AutopilotStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import { ProjectionStoreV2, type ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import { isSnoozed } from "./ThreadSettlementService.ts";

export class AutopilotService extends Context.Service<
  AutopilotService,
  {
    readonly start: (input: AutopilotStart) => Effect.Effect<AutopilotSnapshot, AutopilotError>;
    readonly control: (input: AutopilotControl) => Effect.Effect<AutopilotSnapshot, AutopilotError>;
    readonly subscribe: () => Stream.Stream<AutopilotSnapshot | null, AutopilotError>;
    readonly review: (input: AutopilotReviewCommand) => Effect.Effect<void, AutopilotError>;
    readonly subscribeReview: () => Stream.Stream<AutopilotReviewUpdate | null>;
  }
>()("t3/orchestration-v2/AutopilotService") {}

type Binding = NonNullable<Store.Shift["bindings"][number]>;
const isAutopilotError = Schema.is(AutopilotError);
const encodeStart = Schema.encodeEffect(Schema.fromJsonString(AutopilotStart));
const encodeReview = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        index: Schema.Int,
        title: Schema.String,
        excerpts: Schema.Array(Schema.Struct({ author: Schema.String, text: Schema.String })),
      }),
    ),
  ),
);
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const isoTime = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const identity = (thread: OrchestrationV2ThreadShell) =>
  JSON.stringify([
    thread.projectId,
    thread.providerInstanceId,
    thread.modelSelection,
    thread.runtimeMode,
    thread.interactionMode,
    thread.branch,
    thread.worktreePath,
    thread.toolOverrides,
    thread.latestUserAuthoredMessageAt &&
      DateTime.toEpochMillis(thread.latestUserAuthoredMessageAt),
  ]);

function closeIfNeeded(snapshot: AutopilotSnapshot, now: number): AutopilotSnapshot {
  if (snapshot.status === "finished") return snapshot;
  const busy = snapshot.members.some(occupied);
  const closedBy =
    snapshot.closedBy ??
    // A pre-upgrade shift authorized a specific objective, not the whole thread.
    (!snapshot.systemPrompt
      ? "stopped"
      : now >= deadlineMillis(snapshot.deadline)
        ? "deadline"
        : !busy && !snapshot.members.some((m) => m.status === "ready")
          ? "exhausted"
          : null);
  if (
    !closedBy ||
    (snapshot.status === "draining" && busy && !snapshot.members.some((m) => m.status === "ready"))
  )
    return snapshot;
  return {
    ...snapshot,
    closedBy,
    status: busy ? "draining" : "finished",
    finishedAt: busy ? null : isoTime(now),
    members: snapshot.members.map((member) =>
      member.status !== "ready"
        ? member
        : {
            ...member,
            status: "stopped",
            reason: closedBy === "deadline" ? "Deadline reached." : "Shift stopped.",
          },
    ),
  };
}

export const layer = Layer.effect(
  AutopilotService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService;
    const projections = yield* ProjectionStoreV2;
    const settings = yield* ServerSettingsService;
    const generation = yield* TextGeneration;
    const reviews = yield* Semaphore.make(2);
    const projects = yield* ProjectService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const sql = yield* SqlClient.SqlClient;
    const scheduler = yield* Scheduler;
    const changes = yield* PubSub.sliding<void>(1);
    const due = DueHint.make();
    let enrolled = new Set<ThreadId>();
    const changed = Effect.andThen(due.invalidate, PubSub.publish(changes, undefined));
    const storageError = () =>
      new AutopilotError({ message: "Could not read or save Autopilot state." });
    const load = Store.load(sql).pipe(Effect.mapError(storageError));
    const save = Effect.fn("Autopilot.persist")(function* (revision: number, shift: Store.Shift) {
      const saved = yield* Store.save(sql, revision, shift).pipe(Effect.mapError(storageError));
      if (saved) yield* changed;
      return saved;
    });

    // Scrub deleted threads even after the shift ends, including deletions while offline.
    const current = Effect.gen(function* () {
      while (true) {
        const shift = yield* load;
        if (!shift) return null;
        const { snapshot, bindings } = shift;
        const ids = snapshot.members.filter((_, i) => bindings[i]).map((member) => member.threadId);
        enrolled = new Set(ids);
        if (ids.length === 0) return shift;
        const present = yield* sql<{ thread_id: ThreadId }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN (SELECT value FROM json_each(${encodeIds(ids)}))
      `.pipe(Effect.mapError(storageError));
        if (present.length === ids.length) return shift;
        const remaining = new Set(present.map((row) => row.thread_id));
        const members = snapshot.members.map((member): AutopilotMember =>
          remaining.has(member.threadId)
            ? member
            : {
                ...member,
                checkpoint: null,
                status: "stopped",
                reason: "Thread removed.",
              },
        );
        yield* save(shift.revision, {
          ...shift,
          snapshot: { ...snapshot, members },
          bindings: bindings.map((b, i) =>
            remaining.has(snapshot.members[i]!.threadId) ? b : null,
          ),
        });
      }
    });

    const inspect = Effect.fn("Autopilot.inspect")(
      function* (
        member: Pick<AutopilotMember, "threadId" | "projectId" | "runtimeMode">,
        expected: RunId | null,
        binding?: Binding,
      ) {
        const { threadId } = member;
        const problem = (message: string) => new AutopilotError({ threadId, message });
        const shell = yield* threads.getThreadShell(threadId);
        if (
          !shell ||
          shell.projectId !== member.projectId ||
          shell.latestRunId !== expected ||
          shell.runtimeMode !== member.runtimeMode ||
          (binding && identity(shell) !== binding.identity)
        ) {
          return yield* problem("The thread, its settings or its latest run changed.");
        }
        const reason = autopilotUnavailable(
          shell,
          isSnoozed(shell, yield* Clock.currentTimeMillis),
        );
        if (reason) return yield* problem(reason);
        if (
          !resolveProjectProviderInstanceEnabled(
            yield* settings.getSettings,
            shell.projectId,
            shell.providerInstanceId,
          )
        ) {
          return yield* problem("The selected provider is disabled.");
        }
        const records = yield* projections.getThreadRecords(
          threadId,
          ["runs", "contextTransfers", "runtimeRequests", "subagents"],
          {
            runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
            includeLatestRun: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        if (
          records.runs.some(
            (run) =>
              run.status !== "completed" ||
              run.id !== expected ||
              (run.outputSchema && !run.output) ||
              run.delegatedCompletion?.disposition === "open",
          ) ||
          records.runtimeRequests.length ||
          records.contextTransfers.some(
            (transfer) => transfer.type === "merge_back" && transfer.targetThreadId === threadId,
          ) ||
          records.subagents.some(
            (task) =>
              isOrchestrationV2WorkActive(task.status) ||
              task.completionDelivery?.state === "pending" ||
              task.completionDelivery?.state === "claimed",
          )
        ) {
          return yield* problem("Queued work, a prior result, a request or a handoff is pending.");
        }
        const project = yield* projects.getById(member.projectId);
        if (Option.isNone(project)) return yield* problem("Project is unavailable.");
        const workspace = yield* fs
          .realPath(shell.worktreePath ?? project.value.workspaceRoot)
          .pipe(Effect.mapError(() => problem("Workspace is unavailable.")));
        if (
          (binding && workspace !== binding.workspace) ||
          (shell.worktreePath && !(yield* fs.exists(path.join(workspace, ".git"))))
        ) {
          return yield* problem("The original checkout is no longer available.");
        }
        return { baseline: expected, workspace, identity: identity(shell), lastAdmission: 0 };
      },
      (effect, member) =>
        effect.pipe(
          Effect.mapError((error) =>
            isAutopilotError(error)
              ? error
              : new AutopilotError({
                  message: "Could not verify thread eligibility.",
                  threadId: member.threadId,
                }),
          ),
        ),
    );

    const readEvidence = Effect.fn("Autopilot.readEvidence")(function* (
      thread: OrchestrationV2ThreadShell,
    ) {
      const { id: threadId, projectId } = thread;
      const gate = Review.gate(thread, yield* Clock.currentTimeMillis);
      if (gate) return gate;
      const records = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: 12,
      });
      const { thread: source } = records;
      if (
        source.projectId !== projectId ||
        source.archivedAt ||
        source.deletedAt ||
        source.settledAt ||
        source.settledOverride === "settled" ||
        source.paperclipPolicy ||
        source.workflowRun ||
        isDelegatedAppThread(source)
      ) {
        return Review.manual(
          "The thread changed before review.",
          "Check the current thread before acting.",
        );
      }
      return (
        Review.evidence(thread.title, records.messages) ??
        Review.manual(
          "No recent human request was found.",
          "Check the original request before deciding whether to settle.",
        )
      );
    });

    const validate = Effect.fn("Autopilot.validate")(function* (
      thread: OrchestrationV2ThreadShell,
      advice: SettlementAdvice,
    ) {
      const { id: threadId, latestRunId, projectId, runtimeMode } = thread;
      const latest = yield* threads.getThreadShell(threadId);
      if (
        !latest ||
        latest.latestRunId !== latestRunId ||
        identity(latest) !== identity(thread) ||
        latest.settledAt ||
        latest.settledOverride === "settled" ||
        latest.archivedAt ||
        latest.deletedAt
      ) {
        return Review.manual(
          "The thread changed during review.",
          "Check the current thread before acting.",
        );
      }
      const updatedGate = Review.gate(latest, yield* Clock.currentTimeMillis);
      if (updatedGate) return updatedGate;
      if (advice.action === "continue") {
        const eligibility = yield* Effect.result(
          inspect({ threadId, projectId, runtimeMode }, latestRunId),
        );
        if (Result.isFailure(eligibility))
          return Review.manual(
            eligibility.failure.message,
            "Resolve the restriction in this thread before continuing.",
          );
      }
      return advice;
    });

    const analyze = Effect.fn("Autopilot.analyze")(
      function* (
        config: ServerSettings,
        projectId: OrchestrationV2ThreadShell["projectId"],
        inputs: readonly Review.Evidence[],
        role: "orchestrator" | "suborchestrator",
        compact: boolean,
      ) {
        let modelSelection =
          (role === "suborchestrator" ? config.autopilotSuborchestratorModelSelection : null) ??
          config.autopilotOrchestratorModelSelection;
        if (modelSelection === null) {
          const { settings: project, sources } = resolveProjectSettings(config, projectId);
          modelSelection =
            sources.textGenerationModelSelection !== "environment"
              ? project.textGenerationModelSelection
              : (settings.autopilotFallbackOrchestratorModelSelection ??
                config.textGenerationModelSelection);
        }
        if (!resolveTextGenerationSelectionEnabled(config, projectId, modelSelection.instanceId))
          return null;
        const result = yield* generation
          .generateSettlementAdvice({
            cwd: yield* fs.makeTempDirectoryScoped({ prefix: "autopilot-review-" }),
            projectId,
            modelSelection,
            systemPrompt: Review.systemPrompt(config.autopilotSystemPrompt, role, compact),
            prompt: yield* encodeReview(
              inputs.map((data, index) => ({
                index,
                ...(compact ? Review.summarize(data) : data),
              })),
            ),
          })
          .pipe(Effect.timeout("90 seconds"));
        return Review.decisions(result, inputs.length);
      },
      Effect.scoped,
      reviews.withPermits(1),
      Effect.orElseSucceed(() => null),
    );

    const reviewBatch = Effect.fn("Autopilot.reviewBatch")(function* (
      batch: readonly OrchestrationV2ThreadShell[],
      config: ServerSettings,
      inShift: ReadonlySet<ThreadId>,
      total: number,
    ) {
      const inputs: Review.Evidence[] = [];
      const plans: (SettlementAdvice | number)[] = [];
      for (const thread of batch) {
        if (inShift.has(thread.id)) {
          plans.push({
            action: "wait",
            reason: "Already in an Autopilot shift.",
            next: "Check the shift report when this worker finishes.",
          });
          continue;
        }
        const data = yield* readEvidence(thread).pipe(Effect.orElseSucceed(Review.unavailable));
        if ("action" in data) plans.push(data);
        else plans.push(inputs.push(data) - 1);
      }
      const compact = inputs.length > 1;
      const decisions = inputs.length
        ? yield* analyze(config, batch[0]!.projectId, inputs, "orchestrator", compact)
        : null;
      return yield* Effect.forEach(
        batch,
        (thread, index) =>
          Effect.gen(function* () {
            const plan = plans[index]!;
            let advice: SettlementAdvice;
            if (typeof plan !== "number") advice = plan;
            else {
              let decision = decisions?.[plan];
              // A summary alone cannot justify continuing work or recommending closure.
              if (
                decision &&
                (decision.action === "delegate" ||
                  (compact && (decision.action === "continue" || decision.action === "settle")))
              ) {
                decision = (yield* analyze(
                  config,
                  thread.projectId,
                  [inputs[plan]!],
                  "suborchestrator",
                  false,
                ))?.[0];
              }
              advice =
                !decision || decision.action === "delegate"
                  ? Review.unavailable()
                  : yield* validate(thread, {
                      action: decision.action,
                      reason: decision.reason,
                      next: decision.next,
                    }).pipe(Effect.orElseSucceed(Review.unavailable));
            }
            return {
              threadId: thread.id,
              projectId: thread.projectId,
              runtimeMode: thread.runtimeMode,
              expectedRunId: thread.latestRunId,
              title: thread.title,
              total,
              ...advice,
            };
          }),
        { concurrency: 2 },
      );
    });

    const prepareReview = Effect.fn("Autopilot.prepareReview")(function* (threadId: ThreadId) {
      const shell = yield* projections
        .getShellSnapshot({ location: "active", unsettledOnly: true })
        .pipe(Effect.mapError(storageError));
      const advisor = shell.threads.find((thread) => thread.id === threadId);
      if (
        advisor?.threadKind !== "autopilot" ||
        isSnoozed(advisor, yield* Clock.currentTimeMillis)
      ) {
        return yield* new AutopilotError({
          threadId,
          message: "Open an active Autopilot thread to review.",
        });
      }
      const targets = shell.threads.filter(
        (thread) => thread.threadKind !== "autopilot" && isListedThreadLineage(thread.lineage),
      );
      const shift = (yield* load)?.snapshot;
      const inShift = new Set(
        shift?.status === "finished"
          ? []
          : shift?.members.filter(isAutopilotOwner).map((m) => m.threadId),
      );
      const config = yield* settings.getSettings.pipe(Effect.mapError(storageError));
      // Never send one project's excerpts to another project's configured model.
      const batches: OrchestrationV2ThreadShell[][] = [];
      for (const group of Map.groupBy(targets, (thread) => thread.projectId).values()) {
        const size = group.length > 4 ? 8 : 1;
        for (let i = 0; i < group.length; i += size) batches.push(group.slice(i, i + size));
      }
      return Stream.fromIterable(batches, { chunkSize: 1 }).pipe(
        Stream.mapEffect((batch) => reviewBatch(batch, config, inShift, targets.length), {
          concurrency: 2,
          unordered: true,
        }),
      );
    });

    // A review covers the whole environment. Views only subscribe; closing the last one
    // must not cancel model work or turn a reconnect into a second review.
    const reviewJob = yield* FiberHandle.make();
    const reviewLock = yield* Semaphore.make(1);
    const random = yield* SecureRandom.SecureRandom;
    const reviewChanges = yield* PubSub.sliding<void>(1);
    const notifyReview = PubSub.publish(reviewChanges, undefined).pipe(Effect.asVoid);
    let activeReview: {
      reviewId: string;
      status: AutopilotReviewUpdate["status"];
      rows: AutopilotSuggestion[];
      removed: Set<ThreadId>;
      revision: number;
    } | null = null;
    yield* ServerActivity.register(Effect.sync(() => activeReview?.status === "running"));
    const review = Effect.fn("Autopilot.review")(function* (input: AutopilotReviewCommand) {
      if (input.action === "cancel") {
        if (input.reviewId !== activeReview?.reviewId || activeReview.status !== "running") return;
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* FiberHandle.clear(reviewJob);
            activeReview = null;
            yield* notifyReview;
          }),
        );
      }
      if (activeReview?.status === "running") return;
      const batches = yield* prepareReview(input.threadId);
      const job: NonNullable<typeof activeReview> = {
        reviewId: yield* random.uuidV4(),
        status: "running",
        rows: [],
        removed: new Set(),
        revision: 0,
      };
      const run = Effect.gen(function* () {
        const outcome = yield* Stream.runForEach(batches, (batch) => {
          for (const row of batch) if (!job.removed.has(row.threadId)) job.rows.push(row);
          return notifyReview;
        }).pipe(ServerActivity.track, Effect.exit);
        job.status = outcome._tag === "Success" ? "complete" : "failed";
        yield* notifyReview;
        yield* Effect.sleep("30 minutes");
        if (activeReview === job) {
          activeReview = null;
          yield* notifyReview;
        }
      });
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          activeReview = job;
          yield* notifyReview;
          yield* FiberHandle.run(reviewJob, Effect.interruptible(run));
        }),
      );
    }, reviewLock.withPermits(1));

    const subscribeReview = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(reviewChanges);
          let reviewId: string | undefined;
          let revision = 0;
          let offset = 0;
          const update = (): AutopilotReviewUpdate | null => {
            if (!activeReview) return null;
            if (reviewId !== activeReview.reviewId || revision !== activeReview.revision)
              offset = 0;
            revision = activeReview.revision;
            reviewId = activeReview.reviewId;
            const rows = activeReview.rows.slice(offset);
            const delta = { reviewId, status: activeReview.status, offset, rows };
            offset += rows.length;
            return delta;
          };
          return Stream.concat(
            Stream.succeed(update()),
            Stream.fromSubscription(subscription).pipe(Stream.map(update)),
          );
        }),
      );

    const enroll = Effect.fn("Autopilot.enroll")(function* (
      input: Pick<AutopilotStart, "members" | "acknowledgeFullAccess">,
      existing: readonly AutopilotMember[] = [],
    ) {
      const seen = new Set(existing.map((member) => member.threadId));
      const bindings: Binding[] = [];
      const members: AutopilotMember[] = [];
      for (const { expectedRunId, ...member } of input.members) {
        const { threadId } = member;
        if (seen.has(threadId))
          return yield* new AutopilotError({ threadId, message: "Duplicate thread." });
        seen.add(threadId);
        if (member.runtimeMode === "full-access" && !input.acknowledgeFullAccess) {
          return yield* new AutopilotError({
            threadId,
            message: "Acknowledge unattended full access first.",
          });
        }
        bindings.push(yield* inspect(member, expectedRunId));
        members.push({
          ...member,
          turns: 0,
          status: "ready",
          reason: null,
          runId: null,
          checkpoint: null,
        });
      }
      return { members, bindings, seen };
    });

    const start = Effect.fn("Autopilot.start")(function* (input: AutopilotStart) {
      const prior = yield* current;
      const encoded = yield* encodeStart(input).pipe(Effect.mapError(storageError));
      const key = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(encoded))
        .pipe(Effect.map(Hex.encode), Effect.mapError(storageError));
      if (prior?.snapshot.shiftId === input.shiftId) {
        if (key === prior.digest) return prior.snapshot;
        return yield* new AutopilotError({
          message: "Shift ID already used with different settings.",
        });
      }
      if (
        (prior?.snapshot.shiftId ?? null) !== input.expectedShiftId ||
        (prior && prior.snapshot.status !== "finished")
      ) {
        return yield* new AutopilotError({
          message: "Another shift is active or has replaced this one.",
        });
      }
      const { members, bindings, seen } = yield* enroll(input);
      const now = yield* Clock.currentTimeMillis;
      let deadline: string | null = null;
      if (input.durationMinutes !== null) {
        const end = DateTime.make(now + input.durationMinutes * 60_000);
        if (Option.isNone(end)) {
          return yield* new AutopilotError({
            message: "Duration exceeds the supported date range.",
          });
        }
        deadline = DateTime.formatIso(end.value);
      }
      const snapshot: AutopilotSnapshot = {
        systemPrompt: (yield* settings.getSettings.pipe(Effect.mapError(storageError)))
          .autopilotSystemPrompt,
        shiftId: input.shiftId,
        startedAt: isoTime(now),
        deadline,
        concurrency: input.concurrency,
        status: "running",
        closedBy: null,
        finishedAt: null,
        members,
      };
      if (yield* save(prior?.revision ?? 0, { digest: key, bindings, snapshot })) {
        enrolled = seen;
        return snapshot;
      }
      const winner = yield* load;
      if (winner?.digest === key) return winner.snapshot;
      return yield* new AutopilotError({ message: "Shift changed. Review it before starting." });
    });

    const control = Effect.fn("Autopilot.control")(function* (input: AutopilotControl) {
      const { shiftId, action } = input;
      while (true) {
        const shift = yield* current;
        if (!shift || shift.snapshot.shiftId !== shiftId) {
          return yield* new AutopilotError({ message: "This shift is no longer current." });
        }
        const before = shift.snapshot;
        if (action === "add") {
          if (before.status !== "running" && before.status !== "paused") {
            return yield* new AutopilotError({ message: "This shift is closing or finished." });
          }
          const added = yield* enroll(input, before.members);
          if ((yield* Clock.currentTimeMillis) >= deadlineMillis(before.deadline)) {
            return yield* new AutopilotError({ message: "This shift has expired." });
          }
          const snapshot = { ...before, members: [...before.members, ...added.members] };
          if (
            yield* save(shift.revision, {
              ...shift,
              snapshot,
              bindings: [...shift.bindings, ...added.bindings],
            })
          ) {
            enrolled = added.seen;
            return snapshot;
          }
          continue;
        }
        if (before.status === "draining" || before.status === "finished") return before;
        const now = yield* Clock.currentTimeMillis;
        const snapshot = closeIfNeeded(
          now >= deadlineMillis(before.deadline)
            ? before
            : action === "stop"
              ? { ...before, closedBy: "stopped" }
              : { ...before, status: action === "pause" ? "paused" : "running" },
          now,
        );
        if (yield* save(shift.revision, { ...shift, snapshot })) return snapshot;
      }
    });

    const reconcile = Effect.fn("Autopilot.reconcile")(function* (
      member: AutopilotMember,
      binding: Binding,
      shiftId: string,
    ): Effect.fn.Return<AutopilotMember, ProjectionStoreV2Error | OrchestratorV2Error> {
      if (!member.runId) return member;
      const run = yield* projections.getRun(member.threadId, member.runId);
      if (!run || run.autopilotShiftId !== shiftId) {
        return { ...member, status: "blocked", reason: "The owned run is unavailable." };
      }
      const thread = yield* threads.getThreadShell(member.threadId);
      const takeover =
        !thread ||
        identity(thread) !== binding.identity ||
        thread.latestRunId !== run.id ||
        thread.latestRunStopRequested ||
        thread.archivedAt ||
        thread.settledAt ||
        isSnoozed(thread, yield* Clock.currentTimeMillis);
      const reason = member.reason ?? (takeover ? "Thread changed or was stopped." : null);
      if (
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting" ||
        run.status === "preparing" ||
        run.status === "queued"
      ) {
        const status =
          run.status === "waiting" || thread?.pendingRuntimeRequest ? "waiting" : "running";
        return status === member.status && reason === member.reason
          ? member
          : { ...member, status, reason };
      }
      if (reason) return { ...member, status: "stopped", reason };
      if (run.status !== "completed")
        return {
          ...member,
          status: run.status === "failed" ? "blocked" : "stopped",
          reason: "Run " + run.status + ".",
        };
      return { ...member, ...decideCheckpoint(run.output?.value, member.checkpoint) };
    });

    const dispatch = Effect.fn("Autopilot.dispatch")(function* (
      shift: Store.StoredShift,
      index: number,
    ) {
      const { snapshot, revision } = shift;
      if (!snapshot.systemPrompt) return;
      const member = snapshot.members[index]!;
      const { threadId } = member;
      const binding = shift.bindings[index]!;
      const expectedRunId = member.runId ?? binding.baseline;
      const sequence = yield* threads.getThreadEventSequence(threadId);
      const eligible = inspect(member, expectedRunId, binding);
      const checked = yield* Effect.result(eligible);
      if (Result.isFailure(checked)) {
        const stopped: AutopilotMember = {
          ...member,
          status: "stopped",
          reason: checked.failure.message,
        };
        yield* save(revision, {
          ...shift,
          snapshot: { ...snapshot, members: snapshot.members.with(index, stopped) },
        });
        return;
      }
      const id = ["autopilot", snapshot.shiftId, index, member.turns + 1, revision].join(":");
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      const result = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          messageId,
          threadId,
          text: autopilotPrompt(member, snapshot.deadline, snapshot.systemPrompt),
          outputSchema: autopilotOutputSchema,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: member.runtimeMode,
            interactionMode: "default",
          }),
          Effect.provideService(Store.AutopilotAdmission, {
            commandId,
            messageId,
            threadId,
            expectedRunId,
            sequence,
            revision,
            shiftId: snapshot.shiftId,
            recheck: Effect.isSuccess(eligible),
          }),
          Effect.result,
        );
      // A committed receipt owns the slot even if delivery of the response failed.
      const after = yield* load;
      if (after?.revision !== revision) {
        yield* changed;
        return;
      }
      const drift =
        Result.isFailure(result) && (yield* threads.getThreadEventSequence(threadId)) !== sequence;
      const blocked: AutopilotMember = {
        ...member,
        status: "blocked",
        reason: "Turn could not be admitted.",
      };
      yield* save(
        revision,
        drift
          ? shift
          : {
              ...shift,
              snapshot: {
                ...snapshot,
                members: snapshot.members.with(index, blocked),
              },
            },
      );
    });

    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) => {
        if (event.type === "thread.deleted" && activeReview) {
          const job = activeReview;
          job.removed.add(event.threadId);
          const index = job.rows.findIndex((row) => row.threadId === event.threadId);
          if (index >= 0) {
            job.rows.splice(index, 1);
            job.revision++;
            return Effect.andThen(notifyReview, due.invalidate);
          }
        }
        if (!enrolled.has(event.threadId)) return Effect.void;
        return event.type.startsWith("run.") ||
          event.type.startsWith("thread.") ||
          event.type === "runtime-request.updated" ||
          (event.type === "message.updated" && event.payload.createdBy === "user")
          ? due.invalidate
          : Effect.void;
      }),
    );

    const sweep = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* due.isIdle(now)) return;
      const version = yield* due.version;
      let shift = yield* current;
      if (!shift || shift.snapshot.status === "finished")
        return yield* due.record(version, Infinity, now);
      const before = shift.snapshot;
      const members = [...before.members];
      for (const [index, member] of before.members.entries()) {
        if (!occupied(member)) continue;
        members[index] = yield* reconcile(member, shift.bindings[index]!, before.shiftId).pipe(
          Effect.catch(() => Effect.as(due.invalidate, member)),
        );
      }
      const updated = members.some((member, i) => member !== before.members[i]);
      const snapshot = closeIfNeeded(
        updated ? { ...before, members } : before,
        yield* Clock.currentTimeMillis,
      );
      if (snapshot !== before) {
        if (!(yield* save(shift.revision, { ...shift, snapshot }))) return;
        shift = { ...shift, snapshot, revision: shift.revision + 1 };
      }
      const attempted = new Set<number>();
      const deadline = deadlineMillis(snapshot.deadline);
      while (
        shift &&
        shift.snapshot.shiftId === before.shiftId &&
        shift.snapshot.status === "running"
      ) {
        const index = Store.nextMember(shift);
        if (index < 0 || attempted.has(index) || (yield* Clock.currentTimeMillis) >= deadline)
          break;
        attempted.add(index);
        yield* dispatch(shift, index);
        shift = yield* load;
      }
      yield* due.record(version, snapshot.closedBy ? Infinity : deadline, now);
    });
    yield* scheduler.register("autopilot", sweep);

    const read = current.pipe(Effect.map((state) => state?.snapshot ?? null));
    const subscribe = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.fromEffect(read),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => read)),
          );
        }),
      );
    return { start, control, subscribe, review, subscribeReview };
  }),
);
