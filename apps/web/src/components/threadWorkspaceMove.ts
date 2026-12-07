import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId, ThreadWorkspaceDestination } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { projectEnvironment } from "../state/projects";
import {
  clearFailedThreadWorkspaceMove,
  recordFailedThreadWorkspaceMove,
} from "../state/threadWorkspace";
import { useAtomCommand } from "../state/use-atom-command";
import { useUiStateStore } from "../uiStateStore";
import { sidebarFolderExpansionKeys } from "./Sidebar.logic";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

export interface WorkspaceMoveFailure {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly reason: string;
}

export function workspaceMoveBlockedReason() {
  return m(msg("Finish or stop the thread's current work before moving it."));
}

export type MoveThreadWorkspaces = (
  environmentId: EnvironmentId,
  threads: ReadonlyArray<{ id: ThreadId; title: string }>,
  target: Extract<ThreadWorkspaceDestination, { type: "project" | "scratch" }>,
  onProgress?: (done: number) => void,
) => Promise<{ failures: WorkspaceMoveFailure[]; movedThreadKeys: string[] }>;

export function useMoveThreadWorkspaces(): MoveThreadWorkspaces {
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  return async (environmentId, threads, target, onProgress) => {
    const failures: WorkspaceMoveFailure[] = [];
    const movedThreadKeys: string[] = [];
    const selection = target.type === "scratch" ? "scratch" : target.projectId;
    for (const [index, thread] of threads.entries()) {
      const threadRef = scopeThreadRef(environmentId, thread.id);
      const result = await move({ environmentId, input: { threadId: thread.id, target } });
      if (result._tag === "Failure") {
        const reason =
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Could not change the workspace."));
        recordFailedThreadWorkspaceMove(threadRef, { target: selection, error: reason });
        failures.push({ threadId: thread.id, title: thread.title, reason });
      } else {
        clearFailedThreadWorkspaceMove(threadRef);
        movedThreadKeys.push(scopedThreadKey(threadRef));
      }
      onProgress?.(index + 1);
    }
    return { failures, movedThreadKeys };
  };
}

export function revealWorkspaceMoveFolder(group: SidebarProjectSnapshot) {
  useUiStateStore.getState().setProjectExpanded(sidebarFolderExpansionKeys(group), true);
}

let revealMovedThreads:
  | ((group: SidebarProjectSnapshot, movedThreadKeys: readonly string[]) => void)
  | undefined;

export function registerWorkspaceMoveReveal(handler: NonNullable<typeof revealMovedThreads>) {
  revealMovedThreads = handler;
  return () => {
    if (revealMovedThreads === handler) revealMovedThreads = undefined;
  };
}

export function showWorkspaceMoveSuccess(
  movedThreadKeys: readonly string[],
  projectTitle: string | null,
  group: SidebarProjectSnapshot | undefined,
) {
  const count = movedThreadKeys.length;
  const project = projectTitle ?? m(msg("No project"));
  if (group) revealWorkspaceMoveFolder(group);
  toastManager.add(
    stackedThreadToast({
      type: "success",
      title:
        count === 1
          ? m(msg`Moved to ${{ project }}`)
          : m(msg`Moved ${{ count }} threads to ${{ project }}`),
      ...(group && {
        actionProps: {
          children: m(msg("Show in project")),
          onClick: () => {
            revealMovedThreads?.(group, movedThreadKeys);
            revealWorkspaceMoveFolder(group);
            useUiStateStore.getState().setSidebarProjectScopeKeys([group.projectKey]);
          },
        },
      }),
    }),
  );
}
