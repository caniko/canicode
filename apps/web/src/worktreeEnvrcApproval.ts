import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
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
  | { readonly status: "review" | "approving"; readonly snapshot: WorkspaceEnvironmentSnapshot }
  | { readonly status: "approval-failed"; readonly detail: string | null };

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
  if (state.open && state.request?.id === id && state.review.status !== "approving") {
    publish({ ...state, open: false });
  }
}

function canReviewAndApprove(target: WorkspaceEnvironmentTarget) {
  const { read, approve } = workspaceEnvironmentReviewPermissionAtoms(target);
  return appAtomRegistry.get(read) && appAtomRegistry.get(approve);
}

export async function openWorktreeEnvrcApproval(target: WorkspaceEnvironmentTarget) {
  if (!canReviewAndApprove(target) || state.review.status === "approving") return;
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
  publish({ ...state, review: { status: "approving", snapshot: review.snapshot } });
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
  if (result._tag === "Success") {
    publish({ ...state, open: false, review });
  } else {
    const error = squashAtomCommandFailure(result);
    publish({
      ...state,
      review: { status: "approval-failed", detail: error instanceof Error ? error.message : null },
    });
  }
}
