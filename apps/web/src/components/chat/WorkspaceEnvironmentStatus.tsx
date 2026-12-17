import { useAtomValue } from "@effect/atom-react";
import { T } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import {
  reloadWorkspaceEnvironment,
  useWorkspaceEnvironmentReviewPermission,
  useWorkspaceEnvironmentStatus,
  useWorkspaceTasks,
  workspaceEnvironmentReloadPermissionAtom,
  type WorkspaceEnvironmentTarget,
} from "../../state/workspaceEnvironment";
import { openWorktreeEnvrcApproval } from "../../worktreeEnvrcApproval";
import { BackgroundTasksEntry } from "../BackgroundTasksEntry";
import { Badge } from "../ui/badge";
import type { WorkspaceEnvironmentSnapshot } from "@t3tools/contracts";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

export function WorkspaceEnvironmentBadge({
  target,
}: {
  target: WorkspaceEnvironmentTarget | null;
}) {
  const snapshot = useWorkspaceEnvironmentStatus(target)?.snapshot;
  const tasks = useWorkspaceTasks(target);
  if (tasks.active.length) return <BackgroundTasksEntry workspace={tasks.active} />;
  if (!snapshot || snapshot.status === "absent") return null;
  return (
    <Badge
      size="sm"
      variant={
        snapshot.status === "error"
          ? "error"
          : snapshot.status === "ready"
            ? "secondary"
            : "warning"
      }
    >
      {snapshot.status === "ready" ? (
        snapshot.source === "borrowed-provider" ? (
          <T>direnv borrowed</T>
        ) : (
          <T>direnv ready</T>
        )
      ) : snapshot.status === "denied" ? (
        <T>direnv denied</T>
      ) : snapshot.status === "error" ? (
        <T>direnv error</T>
      ) : (
        <T>direnv blocked</T>
      )}
    </Badge>
  );
}

export function ReviewEnvrcButton({ target }: { target: WorkspaceEnvironmentTarget }) {
  const tasks = useWorkspaceTasks(target);
  if (tasks.active.length) return <BackgroundTasksEntry workspace={tasks.active} />;
  return (
    <Button size="xs" variant="outline" onClick={() => void openWorktreeEnvrcApproval(target)}>
      <T>Review &amp; approve .envrc</T>
    </Button>
  );
}

export function workspaceEnvironmentNeedsAttention(
  snapshot: WorkspaceEnvironmentSnapshot | null | undefined,
) {
  return (
    snapshot?.status === "not-allowed" ||
    snapshot?.status === "denied" ||
    snapshot?.status === "error"
  );
}

export function WorkspaceEnvironmentBanner({
  target,
}: {
  target: WorkspaceEnvironmentTarget | null;
}) {
  const state = useWorkspaceEnvironmentStatus(target);
  const canReview = useWorkspaceEnvironmentReviewPermission(target);
  const canReload = useAtomValue(workspaceEnvironmentReloadPermissionAtom(target));
  const snapshot = state?.snapshot;
  const tasks = useWorkspaceTasks(target);
  if (tasks.active.length) return null;
  if (!target || !snapshot || !workspaceEnvironmentNeedsAttention(snapshot)) return null;
  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <ComposerBanner.Root
        detached
        width="content"
        variant={snapshot.status === "error" ? "error" : "warning"}
      >
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon>
            <TriangleAlertIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content role="status">
            {snapshot.status === "denied" ? (
              <T>This .envrc was previously denied.</T>
            ) : snapshot.status === "error" ? (
              <T>The workspace environment failed to load.</T>
            ) : (
              <T>This .envrc has not been approved.</T>
            )}
          </ComposerBanner.Content>
          {(canReload || (canReview && snapshot.canApprove)) && (
            <ComposerBanner.Actions>
              {canReview && snapshot.canApprove && <ReviewEnvrcButton target={target} />}
              {canReload && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={state?.loading}
                  onClick={() => void reloadWorkspaceEnvironment(target)}
                >
                  <T>Reload</T>
                </Button>
              )}
            </ComposerBanner.Actions>
          )}
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </div>
  );
}
