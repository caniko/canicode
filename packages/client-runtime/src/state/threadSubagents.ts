import * as DateTime from "effect/DateTime";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentUsage,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";

import { resolveLinkedThreadOpen } from "../linkedThread.ts";
import { isActiveSubagentStatus, isTerminalSubagentStatus } from "./subagentRuntime.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";
import { mFallback, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

type Projection = OrchestrationV2ThreadProjection;
type Subagent = OrchestrationV2Subagent;
type RunId = Projection["runs"][number]["id"];

export interface ThreadTurnSubagents {
  readonly runId: RunId | null;
  readonly turnActive: boolean;
  /** No later turn has run since these agents' turn. */
  readonly latestTurn: boolean;
  readonly subagents: ReadonlyArray<Subagent>;
  readonly liveCount: number;
  readonly settledCount: number;
}

export interface SubagentPillSegment {
  readonly label: string;
  readonly accessibilityLabel: string;
}

export interface ThreadAgentHub {
  readonly live: ReadonlyArray<Subagent>;
  readonly settled: ReadonlyArray<Subagent>;
  readonly totals: {
    readonly tokens: number;
    readonly costUsd: number;
    readonly toolCount: number;
  };
}

function orderKey(subagent: Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

function nonRolledBackSubagents(projection: Pick<Projection, "runs" | "subagents">) {
  const rolledBackRunIds = new Set<RunId>();
  for (const run of projection.runs) {
    if (run.status === "rolled_back") rolledBackRunIds.add(run.id);
  }
  const eligible =
    rolledBackRunIds.size === 0
      ? projection.subagents
      : projection.subagents.filter(
          (subagent) => subagent.runId === null || !rolledBackRunIds.has(subagent.runId),
        );
  return { rolledBackRunIds, eligible };
}

export function deriveThreadTurnSubagents(
  projection: Pick<Projection, "runs" | "subagents">,
): ThreadTurnSubagents | null {
  const { rolledBackRunIds, eligible } = nonRolledBackSubagents(projection);
  const [first] = eligible;
  if (first === undefined) return null;
  const activeRun = resolveActiveThreadRun(projection);
  const latestUpdated = eligible.reduce(
    (latest, subagent) =>
      DateTime.toEpochMillis(subagent.updatedAt) > DateTime.toEpochMillis(latest.updatedAt)
        ? subagent
        : latest,
    first,
  );
  // Ordinal, not array position: a reordered queue can leave the projection's runs out of order.
  // Queued and never-started runs have not replaced anything yet.
  const latestStartedRun = projection.runs.reduce<Projection["runs"][number] | null>(
    (latest, run) =>
      run.startedAt !== null &&
      !rolledBackRunIds.has(run.id) &&
      (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  const latestStartedRunHasAgents =
    latestStartedRun !== null &&
    eligible.some((subagent) => subagent.runId === latestStartedRun.id);
  const runId =
    activeRun?.id ?? (latestStartedRunHasAgents ? latestStartedRun.id : latestUpdated.runId);
  const subagents = copySorted(
    eligible.filter(
      (subagent) =>
        subagent.runId === runId ||
        isActiveSubagentStatus(subagent.status) ||
        subagent.workflow !== undefined,
    ),
    (left, right) => orderKey(left) - orderKey(right) || left.id.localeCompare(right.id),
  );
  if (subagents.length === 0) return null;

  let liveCount = 0;
  let settledCount = 0;
  for (const subagent of subagents) {
    if (isActiveSubagentStatus(subagent.status)) liveCount += 1;
    else if (isTerminalSubagentStatus(subagent.status)) settledCount += 1;
  }
  return {
    runId,
    turnActive: activeRun !== null,
    latestTurn: runId === null || latestStartedRun === null || runId === latestStartedRun.id,
    subagents,
    liveCount,
    settledCount,
  };
}

export function deriveThreadAgentHub(
  projection: Pick<Projection, "runs" | "subagents">,
): ThreadAgentHub | null {
  const { eligible } = nonRolledBackSubagents(projection);
  if (eligible.length === 0) return null;
  const live: Array<Subagent> = [];
  const settled: Array<Subagent> = [];
  const totals = { tokens: 0, costUsd: 0, toolCount: 0 };
  for (const subagent of eligible) {
    (isActiveSubagentStatus(subagent.status) ? live : settled).push(subagent);
    totals.tokens += subagent.usage?.tokens ?? 0;
    totals.costUsd += subagent.usage?.costUsd ?? 0;
    totals.toolCount += subagent.usage?.toolCount ?? 0;
  }
  const settledKey = (subagent: Subagent) =>
    DateTime.toEpochMillis(subagent.completedAt ?? subagent.updatedAt);
  live.sort((left, right) => orderKey(left) - orderKey(right) || left.id.localeCompare(right.id));
  settled.sort(
    (left, right) => settledKey(right) - settledKey(left) || left.id.localeCompare(right.id),
  );
  return { live, settled, totals };
}

export function formatSubagentUsage(
  usage: OrchestrationV2SubagentUsage | undefined,
  resolve: M = mFallback,
): string | null {
  if (usage === undefined) return null;
  const parts: Array<string> = [];
  if (usage.tokens !== undefined) {
    parts.push(resolve(msg`${{ tokens: formatTokens(usage.tokens) }} tok`));
  }
  if (usage.costUsd !== undefined) parts.push(formatUsd(usage.costUsd));
  if (usage.contextTokens !== undefined && usage.contextWindow) {
    const percent = Math.round((usage.contextTokens / usage.contextWindow) * 100);
    parts.push(resolve(msg`ctx ${{ percent }}%`));
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

export function formatAgentHubTotals(totals: ThreadAgentHub["totals"], resolve: M = mFallback) {
  const parts: Array<string> = [];
  if (totals.tokens > 0) parts.push(resolve(msg`${{ tokens: formatTokens(totals.tokens) }} tok`));
  if (totals.costUsd > 0) parts.push(formatUsd(totals.costUsd));
  if (totals.toolCount > 0) {
    const { toolCount } = totals;
    parts.push(
      resolve(
        msg`${plural(
          { toolCount },
          {
            one: part`${{ toolCount }} tool`,
            other: part`${{ toolCount }} tools`,
          },
        )}`,
      ),
    );
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

export function resolveSubagentPillSegment(
  turn: ThreadTurnSubagents | null,
  resolve: M = mFallback,
): SubagentPillSegment | null {
  if (turn === null) return null;
  // Finished agents stay reachable until a later turn replaces them; workflows always stay reachable.
  if (
    !turn.turnActive &&
    !turn.latestTurn &&
    turn.liveCount === 0 &&
    !turn.subagents.some((subagent) => subagent.workflow !== undefined)
  ) {
    return null;
  }
  const total = turn.subagents.length;
  if (turn.liveCount > 0) {
    return {
      label: `${turn.liveCount}/${total}`,
      accessibilityLabel: resolve(
        msg`${plural(
          { total },
          {
            one: part`${{ live: turn.liveCount }} of ${{ total }} agent working`,
            other: part`${{ live: turn.liveCount }} of ${{ total }} agents working`,
          },
        )}`,
      ),
    };
  }
  return {
    label: resolve(msg`${{ count: turn.settledCount }} done`),
    accessibilityLabel: resolve(
      msg`${plural(
        { count: turn.settledCount },
        {
          one: part`${{ count: turn.settledCount }} agent done`,
          other: part`${{ count: turn.settledCount }} agents done`,
        },
      )}`,
    ),
  };
}

export interface SubagentThreadTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Set when the thread is read through the environment that links to it, not opened there. */
  readonly linked?: { readonly viaEnvironmentId: EnvironmentId; readonly label: string };
}

/**
 * Where an agent's thread opens: here, in the linked environment that runs it when this app is
 * connected there, or read-only through this environment's link. Once the link is gone a saved
 * environment opens in place, where the app can reconnect to it; with neither, the read-only view
 * says what to link again. Null when there is no thread.
 */
export function subagentThreadTarget(
  subagent: Pick<Subagent, "childThreadId" | "remoteChild">,
  environmentId: EnvironmentId,
  ownConnection: (environmentId: EnvironmentId) => { readonly connected: boolean } | undefined,
  /** Whether `environmentId` still holds a link to the given environment. */
  isLinked: (environmentId: EnvironmentId) => boolean,
): SubagentThreadTarget | null {
  if (subagent.childThreadId !== null) {
    return { environmentId, threadId: subagent.childThreadId };
  }
  const remote = subagent.remoteChild;
  if (remote === undefined) return null;
  const target = { environmentId: remote.environmentId, threadId: remote.threadId };
  const open = resolveLinkedThreadOpen({
    environmentId: remote.environmentId,
    viaEnvironmentId: environmentId,
    own: ownConnection(remote.environmentId),
    linked: isLinked(remote.environmentId),
  });
  return open === "direct"
    ? target
    : { ...target, linked: { viaEnvironmentId: environmentId, label: remote.label } };
}

/** How an agent row's Stop reaches the agent, or null when it offers none. */
export function resolveSubagentStopTarget(
  subagent: Pick<
    Subagent,
    | "id"
    | "threadId"
    | "childThreadId"
    | "status"
    | "origin"
    | "driver"
    | "runId"
    | "nativeTaskRef"
    | "workflow"
  >,
  supportsNativeStop?: boolean,
) {
  if (!isActiveSubagentStatus(subagent.status)) return null;
  if (subagent.workflow !== undefined) {
    return subagent.status === "running" &&
      subagent.origin === "provider_native" &&
      subagent.driver === "claudeAgent" &&
      Boolean(subagent.nativeTaskRef?.nativeId)
      ? {
          kind: "workflow" as const,
          input: { threadId: subagent.threadId, subagentId: subagent.id },
        }
      : null;
  }
  if (subagent.origin === "app_owned" && subagent.childThreadId !== null) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  if (
    subagent.origin === "provider_native" &&
    (supportsNativeStop ?? subagent.driver === "claudeAgent") &&
    subagent.runId !== null &&
    subagent.nativeTaskRef?.strength === "strong" &&
    subagent.nativeTaskRef.nativeId !== null
  ) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  return null;
}
