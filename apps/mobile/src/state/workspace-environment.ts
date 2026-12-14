import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { workspaceTaskState } from "@t3tools/client-runtime/state/backgroundTasks";
import { backgroundTasks } from "./backgroundTasks";
import { createWorkspaceEnvironmentAtoms } from "@t3tools/client-runtime/state/workspaceEnvironment";
import type {
  EnvironmentId,
  ThreadId,
  WorkspaceEnvironmentReloadInput,
  WorkspaceEnvironmentSnapshot,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";

const workspaceEnvironment = createWorkspaceEnvironmentAtoms(connectionAtomRuntime);
const {
  getWorkspaceEnvironmentStatusCommand: getStatus,
  reloadWorkspaceEnvironmentCommand: reload,
  approveWorkspaceEnvironmentCommand: approve,
} = workspaceEnvironment;
const NO_STATUS = Atom.make(null);

export type WorkspaceEnvironmentTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: WorkspaceEnvironmentReloadInput;
};

export interface WorkspaceEnvironmentState {
  readonly target: WorkspaceEnvironmentTarget | null;
  readonly snapshot: WorkspaceEnvironmentSnapshot | undefined;
  readonly blocked: boolean;
  readonly canRead: boolean;
  readonly canReview: boolean;
  readonly failed: boolean;
  readonly loading: boolean;
  readonly updating: boolean;
  readonly reload: (() => void) | null;
}

export function useWorkspaceEnvironmentReviewAccess(environmentId: EnvironmentId | null) {
  const canRead = useAtomValue(getStatus.permissionAtom(environmentId));
  const canApprove = useAtomValue(approve.permissionAtom(environmentId));
  return canRead && canApprove;
}

export function useCanOpenWorkspaceEnvironment(environmentId: EnvironmentId | null) {
  const canRead = useAtomValue(getStatus.permissionAtom(environmentId));
  const canReload = useAtomValue(reload.permissionAtom(environmentId));
  return canRead || canReload;
}

export function useWorkspaceEnvironment(
  environmentId: EnvironmentId | null,
  cwd: string | undefined,
  providerRoot: string | undefined,
  threadId: ThreadId | undefined,
): WorkspaceEnvironmentState {
  const canRead = useAtomValue(getStatus.permissionAtom(environmentId));
  const canApprove = useAtomValue(approve.permissionAtom(environmentId));
  const canReload = useAtomValue(reload.permissionAtom(environmentId));
  const input = cwd ? { cwd, providerRoot, threadId } : null;
  const target = environmentId && input ? { environmentId, input } : null;
  const state = useAtomValue(
    target && (canRead || canReload) ? workspaceEnvironment.statusAtom(target) : NO_STATUS,
  );
  const tasks = workspaceTaskState(
    useAtomValue(backgroundTasks.list),
    environmentId,
    cwd,
    state?.snapshot?.canonicalCwd,
  );
  const finishedTask = tasks.latest?.taskId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read host status when the workspace or access changes
  useEffect(() => {
    if (!environmentId || !cwd || !canRead) return;
    const abort = new AbortController();
    void runAtomCommand(
      appAtomRegistry,
      getStatus,
      {
        environmentId,
        input: { cwd, providerRoot, threadId },
      },
      { signal: abort.signal, reportFailure: false },
    );
    return () => abort.abort();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a completed host task invalidates the workspace snapshot
  }, [environmentId, cwd, providerRoot, threadId, canRead, finishedTask]);

  const snapshot = canRead ? (state?.snapshot ?? undefined) : undefined;
  return {
    target,
    snapshot,
    blocked:
      snapshot?.status === "not-allowed" ||
      snapshot?.status === "denied" ||
      snapshot?.status === "error",
    canRead,
    canReview: canRead && canApprove && snapshot?.canApprove === true,
    failed: (canRead && state?.error != null) || tasks.latest?.status === "failed",
    updating: tasks.active.length > 0,
    loading: state?.loading === true,
    reload:
      target && canReload
        ? () => {
            if (
              !appAtomRegistry.get(reload.permissionAtom(target.environmentId)) ||
              tasks.active.length
            )
              return;
            void runAtomCommand(appAtomRegistry, reload, target);
          }
        : null,
  };
}

export function useWorkspaceEnvironmentReview(target: WorkspaceEnvironmentTarget) {
  const {
    environmentId,
    input: { cwd, providerRoot, threadId },
  } = target;
  const [snapshot, setSnapshot] = useState<WorkspaceEnvironmentSnapshot>();
  const [error, setError] = useState<unknown>(null);
  const [submitted, setSubmitted] = useState(false);
  const inFlight = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load a fresh review from the host only while the review sheet is open
  useEffect(() => {
    const abort = new AbortController();
    if (
      appAtomRegistry.get(getStatus.permissionAtom(environmentId)) &&
      appAtomRegistry.get(approve.permissionAtom(environmentId))
    ) {
      void runAtomCommand(
        appAtomRegistry,
        getStatus,
        {
          environmentId,
          input: { cwd, providerRoot, threadId, includeReview: true },
        },
        { signal: abort.signal, reportFailure: false },
      ).then((result) => {
        if (abort.signal.aborted) return;
        if (result._tag === "Success") setSnapshot(result.value);
        else setError(squashAtomCommandFailure(result));
      });
    }
    return () => abort.abort();
  }, [environmentId, cwd, providerRoot, threadId]);

  const review = snapshot?.review;
  const confirm =
    !submitted && snapshot?.canApprove && review && !review.truncated && error === null
      ? (onSubmitted?: () => void) => {
          if (
            inFlight.current ||
            !appAtomRegistry.get(getStatus.permissionAtom(environmentId)) ||
            !appAtomRegistry.get(approve.permissionAtom(environmentId))
          )
            return;
          inFlight.current = true;
          setSubmitted(true);
          onSubmitted?.();
          void runAtomCommand(appAtomRegistry, approve, {
            environmentId,
            input: {
              ...target.input,
              expectedRcPath: review.rcPath,
              expectedRcRevision: review.rcRevision,
            },
          });
        }
      : null;
  return { snapshot, review, error, confirm };
}
