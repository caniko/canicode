import type { OrchestrationMessageContext, OrchestrationV2RunStatus } from "@t3tools/contracts";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

export interface LoopPrompt {
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
}

/** `remaining` counts the runs still to start after the current one; null repeats until stopped. */
export interface LoopState {
  readonly prompt: LoopPrompt | null;
  readonly remaining: number | null;
  readonly iteration: number;
  /** The newest run the loop has already acted on or must ignore; it is never acted on twice. */
  readonly lastHandledRunId: string | null;
}

export type LoopAction =
  | { readonly type: "wait" }
  | { readonly type: "resend" }
  | { readonly type: "finish" }
  | { readonly type: "disarm" };

const WAIT: LoopAction = { type: "wait" };

const ENDED_UNSUCCESSFULLY: Partial<Record<OrchestrationV2RunStatus, true>> = {
  failed: true,
  interrupted: true,
  cancelled: true,
  rolled_back: true,
};

export function decideLoopAction(input: {
  readonly loop: LoopState | null;
  readonly latestRun: { readonly id: string; readonly status: OrchestrationV2RunStatus } | null;
  readonly hasPendingRequest: boolean;
  readonly latestRunIsAutopilot?: boolean;
}): LoopAction {
  const { loop, latestRun, hasPendingRequest } = input;
  if (loop === null || loop.prompt === null || latestRun === null) return WAIT;
  if (latestRun.id === loop.lastHandledRunId) return WAIT;
  if (input.latestRunIsAutopilot) return { type: "disarm" };
  if (ENDED_UNSUCCESSFULLY[latestRun.status]) return { type: "disarm" };
  if (latestRun.status !== "completed" || hasPendingRequest) return WAIT;
  return loop.remaining === 0 ? { type: "finish" } : { type: "resend" };
}

export type LoopSlashCommand =
  | { readonly kind: "toggle" }
  | { readonly kind: "runs"; runs: number };

/** `/loop` toggles, `/loop N` sets the runs still to start, and `/loop 0` turns it off. */
export function parseLoopSlashCommand(text: string): LoopSlashCommand | null {
  const match = /^\/loop(?:\s+(\d{1,3}))?\s*$/i.exec(text.trim());
  if (!match) return null;
  return match[1] === undefined ? { kind: "toggle" } : { kind: "runs", runs: Number(match[1]) };
}

export function loopTitle(
  { iteration, remaining }: Pick<LoopState, "iteration" | "remaining">,
  resolve: MessageResolver = m,
): string {
  return remaining === null
    ? resolve(msg`Loop · run ${{ iteration }}`)
    : resolve(msg`Loop · run ${{ iteration }} of ${{ total: iteration + remaining }}`);
}

export function loopControlLabel(
  { iteration, remaining }: Pick<LoopState, "iteration" | "remaining">,
  resolve: MessageResolver = m,
): string {
  return remaining === null
    ? resolve(msg("Loop ∞"))
    : resolve(msg`Loop ×${{ total: iteration + remaining }}`);
}

export function loopFinishedTitle(runs: number): string {
  return runs === 1 ? m(msg("Loop finished (1 run)")) : m(msg`Loop finished (${{ runs }} runs)`);
}
