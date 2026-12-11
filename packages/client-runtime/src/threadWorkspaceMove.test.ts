import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./state/models.ts";
import {
  buildThreadWorkspaceMoveCatalog,
  isThreadEligibleForWorkspaceMove,
  isThreadIdleForWorkspaceMove,
  threadNeedsWorkspaceMove,
} from "./threadWorkspaceMove.ts";

const environmentId = EnvironmentId.make("local");
const timestamp = "2026-01-01T00:00:00.000Z";

function project(id: string, overrides: Partial<EnvironmentProject> = {}): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/projects/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function thread(projectId: ProjectId, worktreePath: string | null = null) {
  return { projectId, worktreePath };
}

describe("thread workspace move eligibility", () => {
  it("excludes archived threads, subagents, and threads with a handoff that has not failed", () => {
    const rootThreadId = ThreadId.make("root");
    const active = {
      archivedAt: null,
      lineage: { rootThreadId, parentThreadId: null, relationshipToParent: null },
      handoff: null,
    };
    const handoff = { handoffId: "handoff", environmentId, label: "Other machine" };

    expect(isThreadEligibleForWorkspaceMove(active)).toBe(true);
    expect(isThreadEligibleForWorkspaceMove({ ...active, archivedAt: timestamp })).toBe(false);
    expect(
      isThreadEligibleForWorkspaceMove({
        ...active,
        lineage: { rootThreadId, parentThreadId: rootThreadId, relationshipToParent: "subagent" },
      }),
    ).toBe(false);
    expect(
      isThreadEligibleForWorkspaceMove({ ...active, handoff: { ...handoff, state: "pending" } }),
    ).toBe(false);
    expect(
      isThreadEligibleForWorkspaceMove({
        ...active,
        handoff: { ...handoff, state: "departing" },
      }),
    ).toBe(false);
    expect(
      isThreadEligibleForWorkspaceMove({
        ...active,
        handoff: { ...handoff, state: "departed", threadId: rootThreadId },
      }),
    ).toBe(false);
    expect(
      isThreadEligibleForWorkspaceMove({
        ...active,
        handoff: { ...handoff, state: "failed", lastError: "Disconnected" },
      }),
    ).toBe(true);
  });
});

describe("thread workspace move idleness", () => {
  const idle = {
    runtime: {
      status: "idle" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: null,
      updatedAt: timestamp,
    },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
  };

  it.each(["queued", "running", "waiting"] as const)("rejects a %s runtime", (status) => {
    expect(isThreadIdleForWorkspaceMove({ ...idle, runtime: { ...idle.runtime, status } })).toBe(
      false,
    );
  });

  it("rejects the thread's own pending requests even without an active runtime", () => {
    expect(
      isThreadIdleForWorkspaceMove({ ...idle, runtime: null, hasPendingApprovals: true }),
    ).toBe(false);
    expect(
      isThreadIdleForWorkspaceMove({ ...idle, runtime: null, hasPendingUserInput: true }),
    ).toBe(false);
  });

  it.each(["approval", "user_input"] as const)(
    "allows an idle parent with a rolled-up %s",
    (pendingSubagentRequest) => {
      const parent = { ...idle, pendingSubagentRequest };
      expect(isThreadIdleForWorkspaceMove(parent)).toBe(true);
    },
  );
});

describe("thread workspace move catalog", () => {
  it("offers another project or scratch at the root and prioritizes returning from a worktree", () => {
    const current = project("z-current");
    const other = project("a-other");
    const scratch = project("scratch-space", { isScratch: true });
    const input = { environmentId, projects: [other, current, scratch] };

    const normal = buildThreadWorkspaceMoveCatalog({ ...input, threads: [thread(current.id)] });
    expect(normal.allProjects.map(({ project }) => project.id)).toEqual([other.id]);
    expect(normal.canMoveToScratch).toBe(true);
    expect(normal.showScratch).toBe(true);
    expect(normal.totalEligibleCount).toBe(2);

    const worktree = buildThreadWorkspaceMoveCatalog({
      ...input,
      threads: [thread(current.id, "/worktrees/feature")],
    });
    expect(worktree.allProjects).toMatchObject([
      { project: { id: current.id }, isReturnToRoot: true, returningFromWorktreeCount: 1 },
      { project: { id: other.id }, isReturnToRoot: false, returningFromWorktreeCount: 0 },
    ]);
    const retry = buildThreadWorkspaceMoveCatalog({
      ...input,
      threads: [thread(current.id, "/worktrees/feature")],
      retryTarget: other.id,
    });
    expect(retry.allProjects.map(({ project }) => project.id)).toEqual([other.id, current.id]);

    const alreadyScratch = buildThreadWorkspaceMoveCatalog({
      ...input,
      threads: [thread(scratch.id)],
    });
    expect(alreadyScratch.canMoveToScratch).toBe(false);
    expect(alreadyScratch.showScratch).toBe(false);
  });

  it("counts mixed selections and skips only threads already at the requested destination", () => {
    const destination = project("a-destination");
    const other = project("b-other");
    const scratch = project("scratch-space", { isScratch: true });
    const rooted = thread(destination.id);
    const worktree = thread(destination.id, "/worktrees/feature");
    const elsewhere = thread(other.id);
    const alreadyScratch = thread(scratch.id);
    const threads = [rooted, worktree, elsewhere, alreadyScratch];
    const projects = [destination, other, scratch];
    const projectsById = new Map(projects.map((project) => [project.id, project]));

    const catalog = buildThreadWorkspaceMoveCatalog({ environmentId, threads, projects });
    expect(catalog.allProjects).toMatchObject([
      {
        project: { id: destination.id },
        isReturnToRoot: false,
        returningFromWorktreeCount: 1,
        alreadyRootedCount: 1,
      },
      {
        project: { id: other.id },
        isReturnToRoot: false,
        returningFromWorktreeCount: 0,
        alreadyRootedCount: 1,
      },
    ]);
    expect(catalog.canMoveToScratch).toBe(true);
    expect(
      threads.filter((thread) =>
        threadNeedsWorkspaceMove(
          thread,
          { type: "project", projectId: destination.id },
          projectsById,
        ),
      ),
    ).toEqual([worktree, elsewhere, alreadyScratch]);
    expect(
      threads.filter((thread) =>
        threadNeedsWorkspaceMove(thread, { type: "scratch" }, projectsById),
      ),
    ).toEqual([rooted, worktree, elsewhere]);
  });

  it("retains the destination and retries after a partial failure has already moved the thread", () => {
    const destination = project("z-destination");
    const scratch = project("scratch-space", { isScratch: true });
    const projects = [project("a-other"), destination, scratch];
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    const rooted = thread(destination.id);
    const projectTarget = { type: "project", projectId: destination.id } as const;
    const projectRetry = buildThreadWorkspaceMoveCatalog({
      environmentId,
      threads: [rooted],
      projects,
      retryTarget: destination.id,
    });
    expect(projectRetry.allProjects[0]).toMatchObject({
      project: { id: destination.id },
      isRetryTarget: true,
      alreadyRootedCount: 1,
    });
    expect(
      threadNeedsWorkspaceMove(rooted, projectTarget, projectsById, { forceRetry: true }),
    ).toBe(true);

    const alreadyScratch = thread(scratch.id);
    const scratchRetry = buildThreadWorkspaceMoveCatalog({
      environmentId,
      threads: [alreadyScratch],
      projects,
      retryTarget: "scratch",
    });
    expect(scratchRetry).toMatchObject({
      canMoveToScratch: true,
      showScratch: true,
      isScratchRetryTarget: true,
    });
    expect(
      threadNeedsWorkspaceMove(alreadyScratch, { type: "scratch" }, projectsById, {
        forceRetry: true,
      }),
    ).toBe(true);
  });

  it("offers only active local projects and sorts equal titles by path then ID", () => {
    const first = project("a", { title: "App", workspaceRoot: "/a" });
    const second = project("b", { title: "app", workspaceRoot: "/a", archivedAt: null });
    const third = project("c", { title: "APP", workspaceRoot: "/z" });
    const archived = project("archived", { archivedAt: timestamp });
    const catalog = buildThreadWorkspaceMoveCatalog({
      environmentId,
      threads: [],
      projects: [
        third,
        archived,
        second,
        project("remote", { environmentId: EnvironmentId.make("remote") }),
        project("scratch-space", { isScratch: true }),
        first,
      ],
      retryTarget: archived.id,
    });
    expect(catalog.allProjects.map(({ project }) => project.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
    expect(catalog.allProjects.every(({ isReturnToRoot }) => !isReturnToRoot)).toBe(true);
    expect(catalog.filteredCount).toBe(4);
  });

  it.each([
    ["  PORTAL ", "portal", false],
    [" SHARED/SDK ", "sdk", false],
    [" NO PROJECT ", null, true],
    ["SCrAtCH", null, true],
    [" EMPTY ", null, true],
    [" OHNE ", null, true],
    ["no match", null, false],
  ])("filters eligible destinations for %j", (query, expectedProject, showScratch) => {
    const portal = project("portal", { title: "Customer Portal", workspaceRoot: "/apps/web" });
    const sdk = project("sdk", { title: "Toolkit", workspaceRoot: "/shared/sdk" });
    const catalog = buildThreadWorkspaceMoveCatalog({
      environmentId,
      threads: [thread(ProjectId.make("unlisted-source"))],
      projects: [portal, sdk],
      query,
      scratchSearchTerms: ["Ohne Projekt"],
    });
    expect(catalog.projects.map(({ project }) => project.id)).toEqual(
      expectedProject === null ? [] : [expectedProject],
    );
    expect(catalog.canMoveToScratch).toBe(true);
    expect(catalog.showScratch).toBe(showScratch);
    expect(catalog.totalEligibleCount).toBe(3);
    expect(catalog.filteredCount).toBe(Number(expectedProject !== null) + Number(showScratch));
  });
});
