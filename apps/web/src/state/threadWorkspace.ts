import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadWorkspaceMoveSelection } from "@t3tools/client-runtime/thread-workspace-move";
import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { registerThreadOverlay } from "../components/chat/threadOverlayRetention";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectEnvironment } from "./projects";
import { serverEnvironment } from "./server";

export const canMoveThreadWorkspaceAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadWorkspaceMoves === true &&
      get(projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId)),
  ),
);

interface ThreadWorkspaceDialogOptions {
  readonly candidateProjectIds?: ReadonlyArray<ProjectId>;
}

export interface ThreadWorkspaceDialogRequest extends ThreadWorkspaceDialogOptions {
  readonly id: number;
  readonly kind: "single" | "bulk";
  readonly threads: readonly [ScopedThreadRef, ...ScopedThreadRef[]];
  readonly mode: "project" | "scratch";
}

interface FailedThreadWorkspaceMove {
  readonly target: ThreadWorkspaceMoveSelection;
  readonly error: string;
}

const failedThreadWorkspaceMoves = new Map<string, FailedThreadWorkspaceMove>();

export function recordFailedThreadWorkspaceMove(
  thread: ScopedThreadRef,
  failure: FailedThreadWorkspaceMove,
) {
  failedThreadWorkspaceMoves.set(scopedThreadKey(thread), failure);
}

export function clearFailedThreadWorkspaceMove(thread: ScopedThreadRef) {
  failedThreadWorkspaceMoves.delete(scopedThreadKey(thread));
}

export function readFailedThreadWorkspaceMove(thread: ScopedThreadRef) {
  return failedThreadWorkspaceMoves.get(scopedThreadKey(thread));
}

let nextDialogId = 0;

export const threadWorkspaceDialogAtom = Atom.make<ThreadWorkspaceDialogRequest | null>(null).pipe(
  Atom.keepAlive,
);

registerThreadOverlay((threadKey) => {
  const current = appAtomRegistry.get(threadWorkspaceDialogAtom);
  if (current?.kind === "single" && scopedThreadKey(current.threads[0]) !== threadKey) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
  const palette = useCommandPaletteStore.getState();
  if (
    palette.open &&
    palette.openIntent?.kind === "change-workspace-folder" &&
    scopedThreadKey(palette.openIntent.target.thread) !== threadKey
  ) {
    dispatchCommandPalette({ _tag: "SetOpen", open: false });
  }
});

export function openThreadWorkspaceDialog(
  thread: ScopedThreadRef,
  mode: ThreadWorkspaceDestination["type"],
) {
  if (mode === "directory" || mode === "project-directory") {
    if (isCommandPaletteMounted()) {
      dispatchCommandPalette({ _tag: "OpenWorkspaceFolder", target: { thread, mode } });
    }
    return;
  }
  appAtomRegistry.set(threadWorkspaceDialogAtom, {
    id: ++nextDialogId,
    kind: "single",
    threads: [thread],
    mode,
  });
}

export function openBulkThreadWorkspaceDialog(
  threads: ReadonlyArray<ScopedThreadRef>,
  options?: ThreadWorkspaceDialogOptions,
) {
  const [first, ...rest] = threads;
  if (!first || rest.some((thread) => thread.environmentId !== first.environmentId)) return;
  appAtomRegistry.set(threadWorkspaceDialogAtom, {
    ...options,
    id: ++nextDialogId,
    kind: "bulk",
    threads: [first, ...rest],
    mode: "project",
  });
}

/** Closes the dialog only while it still shows `request`, so a late move result spares a newer one. */
export function closeThreadWorkspaceDialog(request: ThreadWorkspaceDialogRequest) {
  if (appAtomRegistry.get(threadWorkspaceDialogAtom) === request) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
}

export function readCanMoveThreadWorkspace(environmentId: EnvironmentId) {
  return appAtomRegistry.get(canMoveThreadWorkspaceAtom(environmentId));
}
