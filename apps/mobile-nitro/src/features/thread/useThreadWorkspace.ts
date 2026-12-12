import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadWorkspaceMoveSelection } from "@t3tools/client-runtime/thread-workspace-move";
import { missingWorkspacePath, type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { filesystemEnvironment } from "../../state/filesystem.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import { useWorkspaceEnvironment } from "../../state/workspace-environment.ts";

export const failedThreadWorkspaceMoves = new Map<
  string,
  { readonly target: ThreadWorkspaceMoveSelection; readonly error: string }
>();

const NO_PROJECT = Atom.make(null).pipe(Atom.withLabel("nitro:workspace-recovery:no-project"));
const NO_RECOVERY = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:workspace-recovery:none"),
);

export function useCanMoveThreadWorkspace(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  const capable = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadWorkspaceMoves === true,
  );
  return permitted && environmentId !== null && capable;
}

export function useThreadWorkspaceEnvironment(thread: EnvironmentThreadShell | null | undefined) {
  const project = useAtomValue(
    thread ? projectAtomOrNone(thread.environmentId, thread.projectId) : NO_PROJECT,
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

export interface MissingWorkspaceState {
  readonly path: string;
  readonly changeProject: boolean;
  readonly checking: boolean;
  readonly check: () => void;
}

export function useMissingWorkspace(
  thread: EnvironmentThreadShell | null | undefined,
): MissingWorkspaceState | null {
  const project = useAtomValue(
    thread ? projectAtomOrNone(thread.environmentId, thread.projectId) : NO_PROJECT,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;
  const matchesMissing =
    thread != null &&
    cwd != null &&
    cwd !== "" &&
    missingWorkspacePath(thread.runtime?.lastError) === cwd;
  const recoveryAtom = matchesMissing
    ? filesystemEnvironment.workspaceRecovery({
        environmentId: thread.environmentId,
        input: {
          path: cwd,
          failureKey: thread.runtime?.lastErrorSource ?? thread.latestRun?.runId ?? thread.id,
        },
      })
    : null;
  const recovery = useAtomValue(recoveryAtom ?? NO_RECOVERY);
  if (!matchesMissing || recoveryAtom === null) return null;
  // A failed check, such as on a connection without filesystem read, must not block sending.
  if (recovery._tag === "Failure") return null;
  const data = AsyncResult.getOrElse(recovery, () => null);
  if (data?.entries[0]?.kind === "directory") return null;
  return {
    path: cwd,
    changeProject: thread.worktreePath === null && project?.isScratch !== true,
    checking: recovery.waiting,
    check: () => appAtomRegistry.refresh(recoveryAtom),
  };
}
