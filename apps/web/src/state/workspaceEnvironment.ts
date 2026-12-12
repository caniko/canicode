import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { createWorkspaceEnvironmentAtoms } from "@t3tools/client-runtime/state/workspaceEnvironment";
import type { EnvironmentId, ThreadId, WorkspaceEnvironmentReloadInput } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { useEffect } from "react";

import { toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const workspaceEnvironment = createWorkspaceEnvironmentAtoms(connectionAtomRuntime);

export type WorkspaceEnvironmentTarget = Parameters<typeof workspaceEnvironment.statusAtom>[0];

export function workspaceEnvironmentTarget(
  environmentId: EnvironmentId,
  worktreePath: string | null | undefined,
  projectCwd: string | null,
  threadId?: ThreadId,
): WorkspaceEnvironmentTarget | null {
  const cwd = worktreePath ?? projectCwd;
  if (!cwd) return null;
  return {
    environmentId,
    input: {
      cwd,
      ...(worktreePath && projectCwd && worktreePath !== projectCwd
        ? { providerRoot: projectCwd }
        : {}),
      ...(threadId === undefined ? {} : { threadId }),
    },
  };
}

const noStatus = Atom.make(null);
const {
  getWorkspaceEnvironmentStatusCommand,
  approveWorkspaceEnvironmentCommand,
  reloadWorkspaceEnvironmentCommand,
} = workspaceEnvironment;
const reviewInput = (input: WorkspaceEnvironmentReloadInput) => ({ ...input, includeReview: true });

export function workspaceEnvironmentReviewPermissionAtoms(
  target: WorkspaceEnvironmentTarget | null,
) {
  return {
    read: getWorkspaceEnvironmentStatusCommand.permissionAtom(
      target?.environmentId ?? null,
      target ? reviewInput(target.input) : undefined,
    ),
    approve: approveWorkspaceEnvironmentCommand.permissionAtom(
      target?.environmentId ?? null,
      target?.input,
    ),
  };
}

export function useWorkspaceEnvironmentReviewPermission(target: WorkspaceEnvironmentTarget | null) {
  const atoms = workspaceEnvironmentReviewPermissionAtoms(target);
  const canRead = useAtomValue(atoms.read);
  const canApprove = useAtomValue(atoms.approve);
  return target !== null && canRead && canApprove;
}

export function workspaceEnvironmentReloadPermissionAtom(
  target: WorkspaceEnvironmentTarget | null,
) {
  return reloadWorkspaceEnvironmentCommand.permissionAtom(
    target?.environmentId ?? null,
    target?.input,
  );
}

export function useWorkspaceEnvironmentStatus(target: WorkspaceEnvironmentTarget | null) {
  const canRead = useAtomValue(
    getWorkspaceEnvironmentStatusCommand.permissionAtom(
      target?.environmentId ?? null,
      target?.input,
    ),
  );
  return useAtomValue(target && canRead ? workspaceEnvironment.statusAtom(target) : noStatus);
}

export function useLoadWorkspaceEnvironmentStatus(target: WorkspaceEnvironmentTarget | null) {
  const canRead = useAtomValue(
    getWorkspaceEnvironmentStatusCommand.permissionAtom(
      target?.environmentId ?? null,
      target?.input,
    ),
  );
  const environmentId = target?.environmentId;
  const cwd = target?.input.cwd;
  const providerRoot = target?.input.providerRoot;
  const threadId = target?.input.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the host RPC when the viewed workspace or read grant changes
  useEffect(() => {
    if (!canRead || environmentId === undefined || cwd === undefined) return;
    const request = {
      environmentId,
      input: { cwd, providerRoot, threadId },
    };
    if (appAtomRegistry.get(workspaceEnvironment.statusAtom(request)).loading) return;
    void runAtomCommand(appAtomRegistry, getWorkspaceEnvironmentStatusCommand, request, {
      reportFailure: false,
    });
  }, [canRead, environmentId, cwd, providerRoot, threadId]);
}

export function readWorkspaceEnvironmentForReview(target: WorkspaceEnvironmentTarget) {
  return runAtomCommand(
    appAtomRegistry,
    getWorkspaceEnvironmentStatusCommand,
    {
      environmentId: target.environmentId,
      input: reviewInput(target.input),
    },
    { reportFailure: false },
  );
}

export async function reloadWorkspaceEnvironment(target: WorkspaceEnvironmentTarget) {
  if (!appAtomRegistry.get(workspaceEnvironmentReloadPermissionAtom(target))) return;
  const result = await runAtomCommand(appAtomRegistry, reloadWorkspaceEnvironmentCommand, target, {
    reportFailure: false,
  });
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: m(msg("Could not reload the workspace environment.")),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  }
}
