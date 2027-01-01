import {
  EnvironmentId,
  ThreadGroupId,
  type OrchestrationV2ThreadGroup,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";

export interface ThreadGroupSubject {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly updatedAt?: string | undefined;
  readonly group?: OrchestrationV2ThreadGroup | null | undefined;
}

export interface ProjectThreadGroupSummary {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly groupId: ThreadGroupId;
  readonly title: string | null;
  readonly memberCount: number;
}

export interface ThreadGroupCluster<T extends ThreadGroupSubject> {
  readonly kind: "group";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly groupId: ThreadGroupId;
  readonly title: string | null;
  readonly threads: ReadonlyArray<T>;
}

export interface StandaloneThreadCluster<T extends ThreadGroupSubject> {
  readonly kind: "thread";
  readonly thread: T;
}

export type SectionThreadCluster<T extends ThreadGroupSubject> =
  | StandaloneThreadCluster<T>
  | ThreadGroupCluster<T>;

export function scopedThreadGroupKey(environmentId: EnvironmentId, groupId: ThreadGroupId): string {
  return `${environmentId}:${groupId}`;
}

export function parseScopedThreadGroupKey(
  key: string,
): { readonly environmentId: EnvironmentId; readonly groupId: ThreadGroupId } | null {
  const separator = key.indexOf(":");
  if (separator <= 0 || separator === key.length - 1) return null;
  return {
    environmentId: EnvironmentId.make(key.slice(0, separator)),
    groupId: ThreadGroupId.make(key.slice(separator + 1)),
  };
}

export function resolveThreadGroupTitle(
  threads: ReadonlyArray<Pick<ThreadGroupSubject, "group" | "updatedAt">>,
): string | null {
  let latestTitle: string | null = null;
  let latestUpdatedAt = "";
  for (const thread of threads) {
    const raw = thread.group?.title;
    const title = typeof raw === "string" ? raw.trim() : "";
    if (!title) continue;
    const updatedAt = thread.updatedAt ?? "";
    if (latestTitle === null || updatedAt > latestUpdatedAt) {
      latestTitle = title;
      latestUpdatedAt = updatedAt;
    }
  }
  return latestTitle;
}

export function listProjectThreadGroups<T extends ThreadGroupSubject>(
  threads: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ReadonlyArray<ProjectThreadGroupSummary> {
  const byGroupId = new Map<ThreadGroupId, T[]>();
  for (const thread of threads) {
    if (
      thread.environmentId !== environmentId ||
      thread.projectId !== projectId ||
      thread.group == null
    ) {
      continue;
    }
    const members = byGroupId.get(thread.group.id);
    if (members) members.push(thread);
    else byGroupId.set(thread.group.id, [thread]);
  }
  return [...byGroupId.entries()]
    .map(([groupId, members]): ProjectThreadGroupSummary => ({
      key: scopedThreadGroupKey(environmentId, groupId),
      environmentId,
      projectId,
      groupId,
      title: resolveThreadGroupTitle(members),
      memberCount: members.length,
    }))
    .sort((left, right) => {
      if (left.title !== null && right.title === null) return -1;
      if (left.title === null && right.title !== null) return 1;
      if (left.title !== null && right.title !== null) {
        const cmp = left.title.localeCompare(right.title);
        if (cmp !== 0) return cmp;
      }
      return left.groupId.localeCompare(right.groupId);
    });
}

export function clusterSectionThreads<T extends ThreadGroupSubject>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<SectionThreadCluster<T>> {
  const membersByClusterKey = new Map<string, T[]>();
  for (const thread of threads) {
    if (thread.group == null) continue;
    // Key includes projectId so a cross-project mismatch can never merge visually.
    const clusterKey = `${thread.environmentId}\0${thread.projectId}\0${thread.group.id}`;
    const existing = membersByClusterKey.get(clusterKey);
    if (existing) existing.push(thread);
    else membersByClusterKey.set(clusterKey, [thread]);
  }

  const emitted = new Set<string>();
  const clusters: SectionThreadCluster<T>[] = [];
  for (const thread of threads) {
    if (thread.group == null) {
      clusters.push({ kind: "thread", thread });
      continue;
    }
    const clusterKey = `${thread.environmentId}\0${thread.projectId}\0${thread.group.id}`;
    if (emitted.has(clusterKey)) continue;
    emitted.add(clusterKey);
    const members = membersByClusterKey.get(clusterKey) ?? [thread];
    clusters.push({
      kind: "group",
      key: scopedThreadGroupKey(thread.environmentId, thread.group.id),
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      groupId: thread.group.id,
      title: resolveThreadGroupTitle(members),
      threads: members,
    });
  }
  return clusters;
}

export function canGroupThreadsTogether(
  threads: ReadonlyArray<Pick<ThreadGroupSubject, "environmentId" | "projectId">>,
): boolean {
  if (threads.length < 2) return false;
  const first = threads[0]!;
  return threads.every(
    (thread) =>
      thread.environmentId === first.environmentId && thread.projectId === first.projectId,
  );
}

export function canDropThreadsOnThread(
  draggedThreads: ReadonlyArray<ThreadGroupSubject>,
  targetThread: ThreadGroupSubject,
): boolean {
  if (draggedThreads.length === 0) return false;
  for (const thread of draggedThreads) {
    if (
      thread.environmentId !== targetThread.environmentId ||
      thread.projectId !== targetThread.projectId ||
      thread.id === targetThread.id
    ) {
      return false;
    }
  }
  if (targetThread.group != null) {
    return draggedThreads.some((thread) => thread.group?.id !== targetThread.group?.id);
  }
  return true;
}

export function canDropThreadsOnGroup(
  draggedThreads: ReadonlyArray<ThreadGroupSubject>,
  targetGroup: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly groupId: ThreadGroupId;
  },
): boolean {
  if (draggedThreads.length === 0) return false;
  for (const thread of draggedThreads) {
    if (
      thread.environmentId !== targetGroup.environmentId ||
      thread.projectId !== targetGroup.projectId
    ) {
      return false;
    }
  }
  return draggedThreads.some((thread) => thread.group?.id !== targetGroup.groupId);
}
