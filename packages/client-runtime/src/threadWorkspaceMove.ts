import type { EnvironmentId, ProjectId, ThreadWorkspaceDestination } from "@t3tools/contracts";

import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "./state/models.ts";
import { threadCanStartHandoff } from "./state/peerLinks.ts";

export type ThreadWorkspaceMoveSelection = ProjectId | "scratch";

type ThreadWorkspace = Pick<EnvironmentThreadShell, "projectId" | "worktreePath">;
type LocalDestination = Extract<ThreadWorkspaceDestination, { type: "project" | "scratch" }>;

export interface ThreadWorkspaceMoveProjectOption {
  readonly project: EnvironmentProject;
  readonly isReturnToRoot: boolean;
  readonly returningFromWorktreeCount: number;
  readonly alreadyRootedCount: number;
  readonly isRetryTarget: boolean;
}

export interface ThreadWorkspaceMoveCatalog {
  readonly allProjects: ReadonlyArray<ThreadWorkspaceMoveProjectOption>;
  readonly projects: ReadonlyArray<ThreadWorkspaceMoveProjectOption>;
  readonly canMoveToScratch: boolean;
  readonly showScratch: boolean;
  readonly isScratchRetryTarget: boolean;
  readonly totalEligibleCount: number;
  readonly filteredCount: number;
}

export function isThreadEligibleForWorkspaceMove(
  thread: Pick<EnvironmentThreadShell, "archivedAt" | "lineage" | "handoff">,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff)
  );
}

export function isThreadIdleForWorkspaceMove(
  thread: Pick<EnvironmentThreadShell, "runtime" | "hasPendingApprovals" | "hasPendingUserInput">,
): boolean {
  return (
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    !threadRuntimeIsActive(thread.runtime)
  );
}

const SCRATCH_SEARCH_TERMS = ["no project", "scratch", "empty"];

export function buildThreadWorkspaceMoveCatalog(input: {
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<ThreadWorkspace>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly query?: string;
  readonly retryTarget?: ThreadWorkspaceMoveSelection | null;
  readonly scratchSearchTerms?: ReadonlyArray<string>;
}): ThreadWorkspaceMoveCatalog {
  const { environmentId, threads, retryTarget } = input;
  const selectedByProject = new Map<
    ProjectId,
    { rooted: number; inWorktree: number; isScratch: boolean }
  >();
  for (const thread of threads) {
    let selected = selectedByProject.get(thread.projectId);
    if (!selected) {
      selected = { rooted: 0, inWorktree: 0, isScratch: false };
      selectedByProject.set(thread.projectId, selected);
    }
    if (thread.worktreePath === null) {
      selected.rooted += 1;
    } else {
      selected.inWorktree += 1;
    }
  }

  const allProjects: ThreadWorkspaceMoveProjectOption[] = [];
  for (const project of input.projects) {
    if (project.environmentId !== environmentId) {
      continue;
    }
    const selected = selectedByProject.get(project.id);
    if (selected) {
      selected.isScratch = project.isScratch === true;
    }
    if (project.archivedAt != null || project.isScratch) {
      continue;
    }

    const isRetryTarget = retryTarget === project.id;
    const alreadyRootedCount = selected?.rooted ?? 0;
    if (!isRetryTarget && threads.length > 0 && alreadyRootedCount === threads.length) {
      continue;
    }
    const returningFromWorktreeCount = selected?.inWorktree ?? 0;
    allProjects.push({
      project,
      isReturnToRoot: threads.length > 0 && returningFromWorktreeCount === threads.length,
      returningFromWorktreeCount,
      alreadyRootedCount,
      isRetryTarget,
    });
  }
  allProjects.sort(
    (a, b) =>
      Number(b.isRetryTarget) - Number(a.isRetryTarget) ||
      Number(b.isReturnToRoot) - Number(a.isReturnToRoot) ||
      a.project.title.localeCompare(b.project.title, undefined, { sensitivity: "accent" }) ||
      a.project.workspaceRoot.localeCompare(b.project.workspaceRoot) ||
      a.project.id.localeCompare(b.project.id),
  );

  const isScratchRetryTarget = retryTarget === "scratch";
  let canMoveToScratch = isScratchRetryTarget || threads.length === 0;
  if (!canMoveToScratch) {
    for (const selected of selectedByProject.values()) {
      if (!selected.isScratch) {
        canMoveToScratch = true;
        break;
      }
    }
  }

  const query = input.query?.trim().toLowerCase() ?? "";
  const projects = query
    ? allProjects.filter(
        ({ project }) =>
          project.title.toLowerCase().includes(query) ||
          project.workspaceRoot.toLowerCase().includes(query),
      )
    : allProjects;
  const showScratch =
    canMoveToScratch &&
    (!query ||
      SCRATCH_SEARCH_TERMS.some((term) => term.includes(query)) ||
      (input.scratchSearchTerms?.some((term) => term.toLowerCase().includes(query)) ?? false));

  return {
    allProjects,
    projects,
    canMoveToScratch,
    showScratch,
    isScratchRetryTarget,
    totalEligibleCount: allProjects.length + Number(canMoveToScratch),
    filteredCount: projects.length + Number(showScratch),
  };
}

export function threadNeedsWorkspaceMove(
  thread: ThreadWorkspace,
  target: LocalDestination,
  projectsById: ReadonlyMap<ProjectId, Pick<EnvironmentProject, "isScratch">>,
  options?: { readonly forceRetry?: boolean },
): boolean {
  if (options?.forceRetry) {
    return true;
  }
  return target.type === "project"
    ? thread.projectId !== target.projectId || thread.worktreePath !== null
    : projectsById.get(thread.projectId)?.isScratch !== true;
}
