import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "./orchestrationV2.ts";

const ShiftId = Schema.String.check(Schema.isUUID());
const Concurrency = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }));
const Thread = {
  threadId: ThreadId,
  projectId: ProjectId,
  runtimeMode: RuntimeMode,
};
export const AutopilotStart = Schema.Struct({
  scope: Schema.Literal("thread"),
  expectedShiftId: Schema.NullOr(ShiftId),
  shiftId: ShiftId,
  durationMinutes: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  concurrency: Concurrency,
  acknowledgeFullAccess: Schema.Boolean,
  members: Schema.Array(
    Schema.Struct({
      ...Thread,
      expectedRunId: Schema.NullOr(RunId),
    }),
  ).check(Schema.isMinLength(1)),
});
export type AutopilotStart = typeof AutopilotStart.Type;

export const SettlementAdvice = Schema.Struct({
  action: Schema.Literals(["settle", "continue", "wait", "review"]),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)),
  next: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
});
export type SettlementAdvice = typeof SettlementAdvice.Type;

export const AutopilotReviewResult = Schema.Struct({
  decisions: Schema.Array(
    Schema.Struct({
      ...SettlementAdvice.fields,
      index: Schema.Int,
      action: Schema.Literals(["settle", "continue", "wait", "review", "delegate"]),
    }),
  ),
});
export type AutopilotReviewResult = typeof AutopilotReviewResult.Type;

export const AutopilotSuggestion = Schema.Struct({
  ...Thread,
  title: Schema.String,
  expectedRunId: Schema.NullOr(RunId),
  total: Schema.Int,
  ...SettlementAdvice.fields,
});
export type AutopilotSuggestion = typeof AutopilotSuggestion.Type;

export const AutopilotReviewCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("start"), threadId: ThreadId }),
  Schema.Struct({ action: Schema.Literal("cancel"), reviewId: Schema.String }),
]);
export type AutopilotReviewCommand = typeof AutopilotReviewCommand.Type;

export const AutopilotReviewUpdate = Schema.Struct({
  reviewId: Schema.String,
  status: Schema.Literals(["running", "complete", "failed"]),
  offset: Schema.Int,
  rows: Schema.Array(AutopilotSuggestion),
});
export type AutopilotReviewUpdate = typeof AutopilotReviewUpdate.Type;

export const AutopilotControl = Schema.Union([
  Schema.Struct({
    shiftId: ShiftId,
    action: Schema.Literals(["pause", "resume", "stop"]),
  }),
  Schema.Struct({
    shiftId: ShiftId,
    action: Schema.Literal("add"),
    members: AutopilotStart.fields.members,
    acknowledgeFullAccess: Schema.Boolean,
  }),
]);
export type AutopilotControl = typeof AutopilotControl.Type;

const Note = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
const Steps = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
).check(Schema.isMaxLength(5));
export const AutopilotCheckpoint = Schema.Struct({
  state: Schema.Literals(["continue", "done", "blocked"]),
  summary: Note,
  evidence: Steps,
  next: Steps,
  blocker: Schema.NullOr(Note),
});
export type AutopilotCheckpoint = typeof AutopilotCheckpoint.Type;

export const AutopilotMember = Schema.Struct({
  ...Thread,
  status: Schema.Literals(["ready", "running", "waiting", "done", "blocked", "stopped"]),
  turns: Schema.Int,
  runId: Schema.NullOr(RunId),
  checkpoint: Schema.NullOr(AutopilotCheckpoint),
  reason: Schema.NullOr(Schema.String),
});
export type AutopilotMember = typeof AutopilotMember.Type;

export function isAutopilotOwner(member: AutopilotMember) {
  return member.status === "ready" || member.status === "running" || member.status === "waiting";
}

export function autopilotUnavailable(
  thread: OrchestrationV2ThreadShell,
  snoozed: boolean,
): string | null {
  if (thread.threadKind === "autopilot") return "An Autopilot thread cannot be a worker.";
  if (
    !isListedThreadLineage(thread.lineage) ||
    isDelegatedAppThread(thread) ||
    thread.paperclipPolicy ||
    thread.workflowRun ||
    thread.handoff?.state === "pending" ||
    thread.handoff?.state === "departing"
  )
    return "This thread is managed by another workflow or handoff.";
  if (
    thread.archivedAt ||
    thread.deletedAt ||
    thread.settledAt ||
    thread.settledOverride === "settled" ||
    snoozed
  )
    return "Thread is archived, removed, settled or snoozed.";
  if (!thread.latestUserAuthoredMessageAt) return "This thread has no human request to continue.";
  if (thread.interactionMode === "plan" || thread.hasActionableProposedPlan)
    return "Resolve the plan first.";
  if (thread.goal && thread.goal.status !== "complete") return "This thread already has a goal.";
  if (thread.latestRunStopRequested) return "A stop was requested.";
  if (
    thread.pendingRuntimeRequest ||
    thread.pendingGuestMessageCount ||
    thread.blockedOnThreadWait ||
    thread.pendingBackgroundTasks?.length ||
    thread.limitRecovery?.autoResume
  )
    return "Resolve pending work or requests first.";
  if (thread.activeRunId || (thread.status !== "completed" && thread.status !== "idle")) {
    return "Only idle or successfully completed threads can start.";
  }
  return null;
}

export const AutopilotSnapshot = Schema.Struct({
  shiftId: ShiftId,
  systemPrompt: Schema.optionalKey(Schema.String),
  startedAt: IsoDateTime,
  deadline: Schema.NullOr(IsoDateTime),
  concurrency: Concurrency,
  status: Schema.Literals(["running", "paused", "draining", "finished"]),
  closedBy: Schema.NullOr(Schema.Literals(["deadline", "stopped", "exhausted"])),
  finishedAt: Schema.NullOr(IsoDateTime),
  members: Schema.Array(AutopilotMember),
});
export type AutopilotSnapshot = typeof AutopilotSnapshot.Type;

export class AutopilotError extends Schema.TaggedError<AutopilotError>()("AutopilotError", {
  message: Schema.String,
  threadId: Schema.optional(ThreadId),
}) {}
