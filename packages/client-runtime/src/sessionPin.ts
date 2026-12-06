import type { OrchestrationV2ProviderThread, UsageLimitsReport } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type UsageLimitsAccount = UsageLimitsReport["accounts"][number];

export function isSessionPinCommand(prompt: string): boolean {
  return /^\/session\s+pin$/i.test(prompt.trim());
}

/** Model slugs read `<upstream>/<model>`; omp pins apply to that upstream's accounts. */
export function modelUpstreamProvider(model: string | null | undefined): string | null {
  const separator = model?.indexOf("/") ?? -1;
  return model && separator > 0 ? model.slice(0, separator) : null;
}

export function isPinnableAccount(account: UsageLimitsAccount, upstream: string | null): boolean {
  return (
    upstream !== null &&
    account.nativeProvider === upstream &&
    (account.email !== undefined || account.nativeAccountId !== undefined)
  );
}

export function sessionPinCommandText(account: UsageLimitsAccount): string {
  return `/session pin ${account.email ?? account.nativeAccountId}`;
}

const SESSION_PIN_ARGUMENT = /^\/session\s+pin\s+(\S.*)$/i;

/** Messages are oldest first. A completed prompt for this upstream supersedes a pending pin. */
export function activeSessionPinSelector(
  messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly createdAt: string | DateTime.Utc;
    readonly runId: string | null;
  }>,
  runs: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly modelSelection: { readonly model: string };
  }>,
  upstream: string | null,
  recordedAt: string | undefined,
): string | undefined {
  if (upstream === null) return undefined;
  const recorded = recordedAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(recordedAt);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const createdAt =
      typeof message.createdAt === "string"
        ? Date.parse(message.createdAt)
        : DateTime.toEpochMillis(message.createdAt);
    if (createdAt <= recorded) return undefined;
    if (message.role !== "user" || message.runId === null) continue;
    const run = runs.find((candidate) => candidate.id === message.runId);
    if (run === undefined || modelUpstreamProvider(run.modelSelection.model) !== upstream) continue;
    const text = message.text.trim();
    const selector = SESSION_PIN_ARGUMENT.exec(text)?.[1]?.trim().toLowerCase();
    if (selector !== undefined) return selector;
    if (!text.startsWith("/") && run.status === "completed") return undefined;
  }
  return undefined;
}

export interface SessionPin {
  readonly selector: string | undefined;
  readonly credentialPin: string | undefined;
}

export interface ThreadUsagePin {
  readonly upstream: string | null;
  readonly pin: SessionPin;
}

/** A positional selector names no account, so omp's last recorded serving account wins. */
export function pinnedAccount<
  T extends Pick<
    UsageLimitsAccount,
    "nativeProvider" | "email" | "nativeAccountId" | "credentialPin"
  >,
>(accounts: readonly T[], upstream: string | null, pin: SessionPin): T | undefined {
  if (upstream === null) return undefined;
  const { selector, credentialPin } = pin;
  let recorded: T | undefined;
  for (const account of accounts) {
    if (account.nativeProvider !== upstream) continue;
    if (
      selector !== undefined &&
      (account.email?.toLowerCase() === selector ||
        account.nativeAccountId?.toLowerCase() === selector)
    )
      return account;
    if (credentialPin !== undefined && account.credentialPin === credentialPin) {
      if (selector === undefined) return account;
      recorded ??= account;
    }
  }
  return recorded;
}

export function threadAccountPin(
  providerThread:
    | { readonly nativeMetadata?: OrchestrationV2ProviderThread["nativeMetadata"] }
    | undefined,
  upstream: string | null,
) {
  return upstream === null ? undefined : providerThread?.nativeMetadata?.accountPins?.[upstream];
}

export function threadUsagePin(input: {
  readonly model: string | null | undefined;
  readonly providerThread: Parameters<typeof threadAccountPin>[0];
  readonly messages: Parameters<typeof activeSessionPinSelector>[0];
  readonly runs: Parameters<typeof activeSessionPinSelector>[1];
}): ThreadUsagePin {
  const upstream = modelUpstreamProvider(input.model);
  const recorded = threadAccountPin(input.providerThread, upstream);
  return {
    upstream,
    pin: {
      selector: activeSessionPinSelector(
        input.messages,
        input.runs,
        upstream,
        recorded?.recordedAt,
      ),
      credentialPin: recorded?.hash,
    },
  };
}
