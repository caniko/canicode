import { T } from "gt-react";
import { useSyncExternalStore } from "react";

import { useWorkspaceEnvironmentReviewPermission } from "../state/workspaceEnvironment";
import {
  approveReviewedWorktreeEnvrc,
  dismissWorktreeEnvrcApproval,
  openWorktreeEnvrcApproval,
  readWorktreeEnvrcApprovalState,
  subscribeWorktreeEnvrcApprovalHost,
} from "../worktreeEnvrcApproval";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";

export function WorktreeEnvrcApprovalDialogHost() {
  const { open, request, review } = useSyncExternalStore(
    subscribeWorktreeEnvrcApprovalHost,
    readWorktreeEnvrcApprovalState,
    readWorktreeEnvrcApprovalState,
  );
  const canReview = useWorkspaceEnvironmentReviewPermission(request?.target ?? null);
  const snapshot =
    canReview && (review.status === "review" || review.status === "approving")
      ? review.snapshot
      : null;
  const content = snapshot?.review;
  const providerRoot = snapshot ? snapshot.providerRoot : request?.target.input.providerRoot;
  const approving = review.status === "approving";
  const canRetry = review.status === "unavailable" || review.status === "approval-failed";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && request) dismissWorktreeEnvrcApproval(request.id);
      }}
    >
      <AlertDialogPopup className="max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Review .envrc</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              Only approve a file you trust. Direnv runs its commands on this machine with your
              permissions.
            </T>
          </AlertDialogDescription>
          <div className="flex min-w-0 flex-col gap-3 text-left text-sm">
            {request && (
              <dl className="grid min-w-0 gap-1 text-xs">
                <dt className="text-muted-foreground">
                  <T>Workspace directory</T>
                </dt>
                <dd className="wrap-anywhere font-mono">{request.target.input.cwd}</dd>
                {snapshot && snapshot.canonicalCwd !== request.target.input.cwd && (
                  <>
                    <dt className="text-muted-foreground">
                      <T>Resolved directory</T>
                    </dt>
                    <dd className="wrap-anywhere font-mono">{snapshot.canonicalCwd}</dd>
                  </>
                )}
                {providerRoot !== undefined && (
                  <>
                    <dt className="text-muted-foreground">
                      <T>Primary checkout</T>
                    </dt>
                    <dd className="wrap-anywhere font-mono">{providerRoot}</dd>
                  </>
                )}
                {content && (
                  <>
                    <dt className="text-muted-foreground">
                      <T>.envrc path</T>
                    </dt>
                    <dd className="wrap-anywhere font-mono">{content.rcPath}</dd>
                  </>
                )}
              </dl>
            )}
            {!canReview ? (
              <p role="alert">
                <T>This connection cannot review and approve .envrc.</T>
              </p>
            ) : review.status === "loading" ? (
              <p role="status">
                <T>Loading .envrc review…</T>
              </p>
            ) : review.status === "unavailable" ? (
              <p role="alert">
                <T>Could not load a review of this .envrc. Nothing was approved.</T>
              </p>
            ) : review.status === "approval-failed" ? (
              <div role="alert">
                <p>
                  <T>Could not approve .envrc. Review it again before retrying.</T>
                </p>
                {review.detail && (
                  <p className="wrap-anywhere text-muted-foreground">{review.detail}</p>
                )}
              </div>
            ) : (
              content && (
                <>
                  {snapshot.status === "denied" ? (
                    <p className="text-warning">
                      <T>This .envrc was previously denied.</T>
                    </p>
                  ) : snapshot.status === "not-allowed" ? (
                    <p>
                      <T>This .envrc has not been approved.</T>
                    </p>
                  ) : snapshot.source === "borrowed-provider" ? (
                    <p>
                      <T>This workspace is using the primary checkout’s environment.</T>
                    </p>
                  ) : (
                    !snapshot.canApprove && (
                      <p>
                        <T>This .envrc is not awaiting approval.</T>
                      </p>
                    )
                  )}
                  {content.matchesProvider === true && (
                    <p>
                      <T>This .envrc matches the primary checkout’s file.</T>
                    </p>
                  )}
                  {content.matchesProvider === false && (
                    <p>
                      <T>This .envrc differs from the primary checkout’s file.</T>
                    </p>
                  )}
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="text-xs text-muted-foreground">
                      {content.diffPreview ? (
                        <T>Changes from the primary checkout</T>
                      ) : (
                        <T>.envrc preview</T>
                      )}
                    </p>
                    <pre
                      className="max-h-48 overflow-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
                      dir="ltr"
                    >
                      {content.diffPreview || content.rcPreview}
                    </pre>
                    {(content.diffPreview ? content.diffTruncated : content.truncated) && (
                      <p className="text-xs text-muted-foreground">
                        <T>Preview truncated. Inspect the full file before approving.</T>
                      </p>
                    )}
                  </div>
                </>
              )
            )}
          </div>
        </AlertDialogHeader>
        <AlertDialogFooter key={request?.id}>
          <AlertDialogClose render={<Button variant="outline" disabled={approving} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {canRetry && canReview && request && (
            <Button
              variant="outline"
              onClick={() => void openWorktreeEnvrcApproval(request.target)}
            >
              <T>Review again</T>
            </Button>
          )}
          <Button
            disabled={!content || !snapshot?.canApprove || approving}
            onClick={() => {
              if (request) void approveReviewedWorktreeEnvrc(request.id);
            }}
          >
            {approving ? <T>Approving .envrc…</T> : <T>Approve .envrc</T>}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
