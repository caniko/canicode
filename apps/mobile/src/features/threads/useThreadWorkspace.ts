import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadWorkspaceMoveSelection } from "@t3tools/client-runtime/thread-workspace-move";
import { missingWorkspacePath, type EnvironmentId } from "@t3tools/contracts";

import { useProject } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import { useWorkspaceEnvironment } from "../../state/workspace-environment";

export const failedThreadWorkspaceMoves = new Map<
  string,
  { readonly target: ThreadWorkspaceMoveSelection; readonly error: string }
>();

export function useCanMoveThreadWorkspace(environmentId: EnvironmentId | null) {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      environmentId !== null &&
      configs.get(environmentId)?.environment.capabilities.threadWorkspaceMoves === true,
  );
}

export function useThreadWorkspaceEnvironment(thread: EnvironmentThreadShell | null | undefined) {
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  const projectCwd = project?.workspaceRoot;
  const worktreePath = thread?.worktreePath;
  return useWorkspaceEnvironment(
    thread?.environmentId ?? null,
    worktreePath ?? projectCwd,
    worktreePath && projectCwd && worktreePath !== projectCwd ? projectCwd : undefined,
    thread?.id,
  );
}

export function useMissingWorkspace(thread: EnvironmentThreadShell | null | undefined) {
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;
  const recovery = useEnvironmentQuery(
    thread && cwd && missingWorkspacePath(thread.runtime?.lastError) === cwd
      ? filesystemEnvironment.workspaceRecovery({
          environmentId: thread.environmentId,
          input: {
            path: cwd,
            failureKey: thread.runtime?.lastErrorSource ?? thread.latestRun?.runId ?? thread.id,
          },
        })
      : null,
  );
  if (
    !thread ||
    !cwd ||
    missingWorkspacePath(thread.runtime?.lastError) !== cwd ||
    // A failed check, such as on a connection without filesystem read, must not block sending.
    recovery.error !== null ||
    recovery.data?.entries[0]?.kind === "directory"
  )
    return null;
  return {
    path: cwd,
    changeProject: thread.worktreePath === null && project?.isScratch !== true,
    checking: recovery.isPending,
    check: recovery.refresh,
  };
}
