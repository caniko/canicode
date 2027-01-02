import {
  issueTrackerBindingScopes,
  type IssueTrackerConnection,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

const UNSUPPORTED_HOST = msg("Issues cannot be browsed for this host yet.");

/** A tracker's `detail` from the issue list, translated when it is a fixed server line. */
export function issueTrackerDetailText(detail: string, resolve: M = mFallback): string {
  return detail === mFallback(UNSUPPORTED_HOST) ? resolve(UNSUPPORTED_HOST) : detail;
}

/** Whether a project binding reads through this account of the tracker. */
function issueTrackerBindingIsFor(
  binding: IssueTrackerProjectBinding,
  tracker: Pick<IssueTrackerConnection, "tracker" | "accountId">,
): boolean {
  return binding.tracker === tracker.tracker && binding.accountId === tracker.accountId;
}

type TrackerAccount = Pick<IssueTrackerConnection, "tracker" | "accountId">;

export function boundIssueTrackerScopes(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
): ReadonlyArray<string> {
  return binding !== undefined && issueTrackerBindingIsFor(binding, tracker)
    ? issueTrackerBindingScopes(binding)
    : [];
}

export function issueTrackerBindingFor(
  { tracker, accountId }: TrackerAccount,
  current: ReadonlyArray<string>,
  scopes: ReadonlyArray<string>,
): IssueTrackerProjectBinding | null {
  const kept = current.filter((key) => scopes.includes(key));
  const [scope, ...additionalScopes] = [...kept, ...scopes.filter((key) => !kept.includes(key))];
  if (scope === undefined) return null;
  return {
    tracker,
    ...(accountId === undefined ? {} : { accountId }),
    scope,
    ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
  };
}
