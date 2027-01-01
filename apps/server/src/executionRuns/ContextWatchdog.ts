import {
  type BudgetConfig,
  type CompiledThread,
  type ExecutionRunNodeState,
  HandoffManifest,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_CONTINUATIONS = 3;

export function evaluateContextPressure({
  tokensUsed,
  compactionWarning,
  budget,
  continuationsUsed,
}: {
  tokensUsed: number;
  compactionWarning: boolean;
  budget: BudgetConfig;
  continuationsUsed: number;
}): {
  action: "continue" | "warn_wrap_up" | "bailout_handoff" | "fail_budget_exhausted";
  reason?: string;
} {
  const needsHandoff = compactionWarning || tokensUsed >= budget.stop;
  // The last continuation can finish, but cannot start another worker.
  if (
    continuationsUsed > MAX_CONTINUATIONS ||
    (continuationsUsed === MAX_CONTINUATIONS && needsHandoff)
  ) {
    return { action: "fail_budget_exhausted", reason: "Continuation limit reached." };
  }
  if (needsHandoff) {
    return {
      action: "bailout_handoff",
      reason: compactionWarning ? "Provider warned of compaction." : "Context stop reached.",
    };
  }
  return { action: tokensUsed >= budget.handoff ? "warn_wrap_up" : "continue" };
}

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(HandoffManifest));
const isManifest = Schema.is(HandoffManifest);
const missingHandoff = {
  summary: "No valid worker handoff was received.",
  verificationResults: "Unknown.",
  remainingWork: "Inspect the current worktree and verify the original acceptance criteria.",
};
const missingHandoffWords = Object.values(missingHandoff).join(" ").split(/\s+/).length;

function fallbackManifest(
  threadId: HandoffManifest["threadId"],
  continuationIndex: number,
): HandoffManifest {
  return HandoffManifest.make({
    threadId,
    continuationIndex,
    ...missingHandoff,
    wordCount: missingHandoffWords,
    changedFiles: [],
    // A timeout supplies no worker timestamp. Keep replayed fallbacks identical.
    createdAt: "1970-01-01T00:00:00.000Z",
  });
}

export function parseAndValidateHandoffManifest(
  rawText: string | null | undefined,
  planThreadId: ExecutionRunNodeState["planThreadId"],
  continuationIndex: number,
): { ok: true; manifest: HandoffManifest } | { ok: false; fallbackManifest: HandoffManifest } {
  const decoded = decodeManifest(rawText);
  if (
    Option.isSome(decoded) &&
    decoded.value.threadId === planThreadId &&
    decoded.value.continuationIndex === continuationIndex
  ) {
    return { ok: true, manifest: decoded.value };
  }
  return { ok: false, fallbackManifest: fallbackManifest(planThreadId, continuationIndex) };
}

const MAX_FIELD_UNITS = 4_096;

function formatPaths(paths: readonly string[]): string {
  let result = "";
  for (const path of paths) {
    if (result.length + path.length + 3 > MAX_FIELD_UNITS) return `${result}\n- [truncated]`;
    result += `\n- ${path}`;
  }
  return result;
}

function boundedText(text: string, limit = MAX_FIELD_UNITS): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  const start = text.slice(0, half).trimEnd();
  const end = text.slice(text.length - half).trimStart();
  return start || end ? `${start}…${end}`.toWellFormed() : "";
}

export function buildContinuationTaskPrompt(
  thread: Pick<CompiledThread, "id" | "prompt" | "ownedFiles" | "readOnlyRefs"> &
    Partial<Pick<ExecutionRunNodeState, "worktreePath">>,
  manifest: HandoffManifest,
  budget: BudgetConfig,
): string {
  const handoff =
    manifest.threadId === thread.id && isManifest(manifest)
      ? manifest
      : fallbackManifest(thread.id, manifest.continuationIndex);
  // Reserve space for the binding and handoff even if the contract alone exceeds the wire limit.
  const contract = boundedText(thread.prompt, Math.min(64_000, budget.target));
  const path = thread.worktreePath;
  const worktree = path && path.length <= MAX_FIELD_UNITS ? path : "Use the current worktree.";
  return [
    `Worktree: ${worktree}`,
    `Original contract and acceptance criteria (${thread.id}):\n${contract}`,
    `Owned files (edit only; reads unrestricted):${formatPaths(thread.ownedFiles)}`,
    `Reference files (starting points):${formatPaths(thread.readOnlyRefs)}`,
    `Handoff Manifest (${handoff.threadId}, continuation ${handoff.continuationIndex}):`,
    `Summary: ${boundedText(handoff.summary)}`,
    `Changed files:${formatPaths(handoff.changedFiles)}`,
    `Verification: ${boundedText(handoff.verificationResults)}`,
    `Remaining work: ${boundedText(handoff.remainingWork)}`,
  ].join("\n\n");
}
