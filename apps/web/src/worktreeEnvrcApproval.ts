import { runAtomCommand, isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import { m } from "./i18n/messages";
import { toastManager } from "./components/ui/toast";
import type { WorkspaceEnvironmentSnapshot } from "@t3tools/contracts";

import { appAtomRegistry } from "./rpc/atomRegistry";
import {
  readWorkspaceEnvironmentForReview,
  workspaceEnvironment,
  workspaceEnvironmentReviewPermissionAtoms,
  type WorkspaceEnvironmentTarget,
} from "./state/workspaceEnvironment";

type ReviewState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "review"; readonly snapshot: WorkspaceEnvironmentSnapshot };

let state: {
  readonly open: boolean;
  readonly request: { readonly id: number; readonly target: WorkspaceEnvironmentTarget } | null;
  readonly review: ReviewState;
} = { open: false, request: null, review: { status: "loading" } };
let lastRequestId = 0;
const listeners = new Set<() => void>();

function publish(next: typeof state) {
  state = next;
  for (const listener of listeners) listener();
}

export function readWorktreeEnvrcApprovalState() {
  return state;
}

export function subscribeWorktreeEnvrcApprovalHost(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && state.request) dismissWorktreeEnvrcApproval(state.request.id);
  };
}

export function dismissWorktreeEnvrcApproval(id: number) {
  if (state.open && state.request?.id === id) {
    publish({ ...state, open: false });
  }
}

function canReviewAndApprove(target: WorkspaceEnvironmentTarget) {
  const { read, approve } = workspaceEnvironmentReviewPermissionAtoms(target);
  return appAtomRegistry.get(read) && appAtomRegistry.get(approve);
}

export async function openWorktreeEnvrcApproval(target: WorkspaceEnvironmentTarget) {
  if (!canReviewAndApprove(target)) return;
  const request = { id: ++lastRequestId, target };
  publish({ open: true, request, review: { status: "loading" } });
  const result = await readWorkspaceEnvironmentForReview(target);
  if (!state.open || state.request?.id !== request.id) return;
  publish({
    ...state,
    review:
      result._tag === "Success" && result.value.review && canReviewAndApprove(target)
        ? { status: "review", snapshot: result.value }
        : { status: "unavailable" },
  });
}

export async function approveReviewedWorktreeEnvrc(id: number) {
  const { request, review, open } = state;
  if (!open || request?.id !== id || review.status !== "review" || !review.snapshot.canApprove)
    return;
  const { target } = request;
  const content = review.snapshot.review;
  if (!content || !canReviewAndApprove(target)) return;
  dismissWorktreeEnvrcApproval(id);
  const result = await runAtomCommand(
    appAtomRegistry,
    workspaceEnvironment.approveWorkspaceEnvironmentCommand,
    {
      environmentId: target.environmentId,
      input: {
        ...target.input,
        expectedRcPath: content.rcPath,
        expectedRcRevision: content.rcRevision,
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    toastManager.add({
      type: "error",
      title: m(msg("Could not approve .envrc. Review it again before retrying.")),
    });
  } else if (
    result._tag === "Success" &&
    result.value.status === "error" &&
    !result.value.cancelled
  ) {
    toastManager.add({ type: "error", title: m(msg("The workspace environment failed to load.")) });
  }
}
