import { useAtomValue } from "@effect/atom-react";
import type {
  KnownTerminalSession,
  TerminalGridSize,
} from "@t3tools/client-runtime/state/terminal";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { restartingTerminalSessionsAtom } from "../../state/terminalSessions";
import { terminalEnvironment } from "../../state/terminal";
import {
  useWorkspaceEnvironmentReviewPermission,
  workspaceEnvironmentTarget,
} from "../../state/workspaceEnvironment";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ReviewEnvrcButton } from "../chat/WorkspaceEnvironmentStatus";
import { Button } from "../ui/button";
import { restartWorkspaceShell } from "./restartWorkspaceShell";

export function TerminalWorkspaceEnvironmentNotice({
  threadRef,
  session,
  projectCwd,
  terminalLabel,
  canOperateTerminal,
  readGrid,
}: {
  threadRef: ScopedThreadRef;
  session: KnownTerminalSession;
  projectCwd: string;
  terminalLabel: string;
  canOperateTerminal: boolean;
  readGrid: () => TerminalGridSize | null;
}) {
  const { summary, workspaceEnvironment } = session.state;
  const needsLocalApproval =
    workspaceEnvironment &&
    (workspaceEnvironment.status === "not-allowed" ||
      workspaceEnvironment.status === "denied" ||
      (workspaceEnvironment.status === "ready" &&
        workspaceEnvironment.source === "borrowed-provider" &&
        !workspaceEnvironment.applied));
  const providerRoot =
    summary?.worktreePath && summary.worktreePath !== projectCwd ? projectCwd : null;
  const target =
    summary && needsLocalApproval
      ? workspaceEnvironmentTarget(threadRef.environmentId, summary.cwd, providerRoot)
      : null;
  const canReview = useWorkspaceEnvironmentReviewPermission(target);
  const canRestart = useAtomValue(
    terminalEnvironment.restart.permissionAtom(threadRef.environmentId),
  );
  const restarting = useAtomValue(
    restartingTerminalSessionsAtom(threadRef.environmentId, threadRef.threadId),
  ).some((previous) => previous.target.terminalId === session.target.terminalId);
  const stale = workspaceEnvironment?.stale === true;
  if (!summary || (!stale && !needsLocalApproval && !restarting)) return null;

  return (
    <div className="shrink-0 p-1">
      <ComposerBanner.Root detached variant={stale ? "warning" : "info"}>
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon>
            <TriangleAlertIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content role="status">
            {restarting ? (
              <T>
                Restarting <Var>{terminalLabel}</Var>…
              </T>
            ) : stale ? (
              <T>
                The workspace environment for <Var>{terminalLabel}</Var> is outdated. Restarting
                stops the running shell.
              </T>
            ) : (
              <T>Interactive shells need local .envrc approval.</T>
            )}
          </ComposerBanner.Content>
          {(stale || needsLocalApproval) && (
            <ComposerBanner.Actions>
              {target && canReview && <ReviewEnvrcButton target={target} />}
              {stale && canOperateTerminal && canRestart && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={restarting}
                  onClick={() => void restartWorkspaceShell(threadRef, summary, readGrid())}
                >
                  <T>Restart shell</T>
                </Button>
              )}
            </ComposerBanner.Actions>
          )}
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </div>
  );
}
