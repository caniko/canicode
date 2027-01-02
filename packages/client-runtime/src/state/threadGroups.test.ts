import { EnvironmentId, ProjectId, ThreadGroupId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canDropThreadsOnGroup,
  canDropThreadsOnThread,
  canGroupThreadsTogether,
  clusterSectionThreads,
  listProjectThreadGroups,
  parseScopedThreadGroupKey,
  resolveThreadGroupTitle,
  scopedThreadGroupKey,
  type ThreadGroupSubject,
} from "./threadGroups.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJ_1 = ProjectId.make("proj-1");
const PROJ_2 = ProjectId.make("proj-2");
const GROUP_1 = ThreadGroupId.make("group-1");
const GROUP_2 = ThreadGroupId.make("group-2");

function makeThread(id: string, overrides: Partial<ThreadGroupSubject> = {}): ThreadGroupSubject {
  return {
    environmentId: ENV_A,
    id: ThreadId.make(id),
    projectId: PROJ_1,
    updatedAt: "2026-12-20T00:00:00.000Z",
    group: null,
    ...overrides,
  };
}

describe("threadGroups", () => {
  it("round-trips scoped thread group keys", () => {
    const key = scopedThreadGroupKey(ENV_A, GROUP_1);
    expect(key).toBe("env-a:group-1");
    expect(parseScopedThreadGroupKey(key)).toEqual({
      environmentId: ENV_A,
      groupId: GROUP_1,
    });
    expect(parseScopedThreadGroupKey("invalid")).toBeNull();
  });

  it("clusters grouped threads at their leading member and keeps different projects separate", () => {
    const t1 = makeThread("t-1", { group: { id: GROUP_1, title: "Auth" } });
    const t2 = makeThread("t-2");
    const t3 = makeThread("t-3", { group: { id: GROUP_1, title: "Auth" } });
    const t4 = makeThread("t-4", {
      projectId: PROJ_2,
      group: { id: GROUP_1, title: "Other Project" },
    });

    const clusters = clusterSectionThreads([t1, t2, t3, t4]);
    expect(clusters).toHaveLength(3);
    expect(clusters[0]).toMatchObject({
      kind: "group",
      groupId: GROUP_1,
      projectId: PROJ_1,
      title: "Auth",
    });
    if (clusters[0]?.kind === "group") {
      expect(clusters[0].threads.map((t) => t.id)).toEqual([t1.id, t3.id]);
    }
    expect(clusters[1]).toEqual({ kind: "thread", thread: t2 });
    expect(clusters[2]).toMatchObject({
      kind: "group",
      groupId: GROUP_1,
      projectId: PROJ_2,
      title: "Other Project",
    });
  });

  it("resolves group title from the most recently updated member with a non-empty title", () => {
    expect(
      resolveThreadGroupTitle([
        makeThread("t-1", {
          updatedAt: "2026-12-20T01:00:00.000Z",
          group: { id: GROUP_1, title: "Older" },
        }),
        makeThread("t-2", {
          updatedAt: "2026-12-20T02:00:00.000Z",
          group: { id: GROUP_1, title: "Newer" },
        }),
      ]),
    ).toBe("Newer");
  });

  it("lists distinct project groups sorted by title with untitled last", () => {
    const groups = listProjectThreadGroups(
      [
        makeThread("t-1", { group: { id: GROUP_2, title: null } }),
        makeThread("t-2", { group: { id: GROUP_1, title: "Billing" } }),
        makeThread("t-3", { group: { id: GROUP_1, title: "Billing" } }),
        makeThread("t-4", { projectId: PROJ_2, group: { id: GROUP_1, title: "Other" } }),
      ],
      ENV_A,
      PROJ_1,
    );
    expect(groups.map((g) => ({ id: g.groupId, title: g.title, count: g.memberCount }))).toEqual([
      { id: GROUP_1, title: "Billing", count: 2 },
      { id: GROUP_2, title: null, count: 1 },
    ]);
  });

  it("enforces same-project rules for grouping and drag-on-top targets", () => {
    const a = makeThread("a");
    const b = makeThread("b");
    const otherProj = makeThread("c", { projectId: PROJ_2 });
    const otherEnv = makeThread("d", { environmentId: ENV_B });
    const inGroup1A = makeThread("g1-a", { group: { id: GROUP_1, title: "G1" } });
    const inGroup1B = makeThread("g1-b", { group: { id: GROUP_1, title: "G1" } });

    expect(canGroupThreadsTogether([a])).toBe(false);
    expect(canGroupThreadsTogether([a, b])).toBe(true);
    expect(canGroupThreadsTogether([a, otherProj])).toBe(false);
    expect(canGroupThreadsTogether([a, otherEnv])).toBe(false);

    expect(canDropThreadsOnThread([a], b)).toBe(true);
    expect(canDropThreadsOnThread([a], a)).toBe(false);
    expect(canDropThreadsOnThread([a], otherProj)).toBe(false);
    expect(canDropThreadsOnThread([a], otherEnv)).toBe(false);
    expect(canDropThreadsOnThread([a, otherProj], b)).toBe(false);
    expect(canDropThreadsOnThread([inGroup1A], inGroup1B)).toBe(false);
    expect(canDropThreadsOnThread([a, inGroup1A], inGroup1B)).toBe(true);

    expect(
      canDropThreadsOnGroup([a], { environmentId: ENV_A, projectId: PROJ_1, groupId: GROUP_1 }),
    ).toBe(true);
    expect(
      canDropThreadsOnGroup([inGroup1A], {
        environmentId: ENV_A,
        projectId: PROJ_1,
        groupId: GROUP_1,
      }),
    ).toBe(false);
    expect(
      canDropThreadsOnGroup([otherProj], {
        environmentId: ENV_A,
        projectId: PROJ_1,
        groupId: GROUP_1,
      }),
    ).toBe(false);
  });
});
