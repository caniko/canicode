import type { LegendListRef } from "@legendapp/list/react-native";
import type { ThreadListView } from "@t3tools/client-runtime/state/models";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { useLocale, useMessages } from "gt-react-native";
import { type RefObject, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { useStableCallback } from "../../lib/useStableCallback";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
  resolveThreadListV2SnoozePresetsByEnvironment,
  threadListInboxReturns,
  threadListV2LayoutTime,
} from "./threadListV2";
import {
  adjacentThreadMoveDestination,
  computeVisibleThreadMoveAvailability,
  type OrderRow,
  type ThreadMoveAvailability,
  type ThreadMoveDestination,
} from "./threadOrder";

export function useScrollToRevealedThread(
  listRef: RefObject<LegendListRef | null>,
  items: ReadonlyArray<{ readonly key: string }>,
  reveal: { readonly threadKey: string } | null | undefined,
) {
  const scrolled = useRef<typeof reveal>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list once the moved row is present
  useEffect(() => {
    if (!reveal || scrolled.current === reveal || listRef.current === null) return;
    const key = `v2-thread:${reveal.threadKey}`;
    const index = items.findIndex((item) => item.key === key);
    if (index < 0) return;
    scrolled.current = reveal;
    void listRef.current.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
  }, [items, listRef, reveal]);
}

/**
 * Screens' select handlers read the content-only key set; a fresh one per list rebuild gave
 * every row a new handler whenever any thread shell changed. Keyed by a string, the set keeps
 * its identity until its keys change.
 */
function useKeySet(newlineSeparatedKeys: string): ReadonlySet<string> {
  return useMemo(
    () => new Set(newlineSeparatedKeys.length === 0 ? [] : newlineSeparatedKeys.split("\n")),
    [newlineSeparatedKeys],
  );
}

export function useThreadListV2SnoozePresets(
  settings: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
) {
  const resolve = useMessages();
  const locale = useLocale();
  const minute = threadListMinute(now);
  const presetsByEnvironment = useMemo(
    () => resolveThreadListV2SnoozePresetsByEnvironment(settings, minute, resolve, locale),
    [settings, minute, resolve, locale],
  );
  return { locale, presetsByEnvironment };
}

function threadListMinute(now: string) {
  return `${now.slice(0, 16)}:00.000Z`;
}

type LayoutInput = Parameters<typeof buildThreadListV2Items>[0];

/**
 * The React Compiler drops unread dependencies, so pass the expired-grace version through
 * this call to keep inbox updates tied to its subscription.
 */
function observeInbox(
  threads: Parameters<typeof threadListInboxReturns.observe>[0],
  _expiredGraceVersion: number,
) {
  return threadListInboxReturns.observe(threads);
}

/**
 * Shelf callbacks prevent compiler caching across the whole derivation, so each stage keeps
 * its own memo boundary to preserve the list's identity during unrelated navigation renders.
 */
export function useThreadListV2(input: {
  readonly threadListView?: ThreadListView;
  readonly threads: LayoutInput["threads"];
  readonly orderThreads: LayoutInput["threads"];
  readonly moveThread: (
    thread: LayoutInput["threads"][number],
    destination: ThreadMoveDestination,
  ) => Promise<boolean>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly searchQuery: string;
  /** Threads that match the search by content, keyed like `threadSearchMatchKey`. */
  readonly searchMatches: ReadonlyMap<string, unknown>;
  readonly projectTitleByKey?: LayoutInput["projectTitleByKey"];
  readonly environmentLabelById?: LayoutInput["environmentLabelById"];
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly settledLimit: number;
  readonly now: string;
  readonly pendingOrder: LayoutInput["pendingOrder"];
  readonly shelfPreferencesLoaded: boolean;
  readonly workingShelfEnabled: boolean;
  readonly workingShelfExpanded: boolean;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly selectedThreadKey: string | null;
  readonly collapsedThreadGroupKeys?: ReadonlySet<string>;
}) {
  // Rows hold resolved text, so two builds of an unchanged row compare equal; a language switch rebuilds them.
  const messages = useMessages();
  const { threads, workingShelfEnabled } = input;
  const layoutTime = useMemo(
    () => threadListV2LayoutTime({ threads, now: input.now, searchQuery: input.searchQuery }),
    [threads, input.now, input.searchQuery],
  );
  // A thread can stop working when the threads change, or when its exit grace expires.
  const inboxVersion = useSyncExternalStore(
    threadListInboxReturns.subscribe,
    threadListInboxReturns.getSnapshot,
  );
  const inbox = useMemo(
    () => observeInbox(workingShelfEnabled ? threads : null, inboxVersion),
    [threads, workingShelfEnabled, inboxVersion],
  );
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const scopes = useMemo(
    () =>
      resolveOlderSettledScopes({
        environmentIds:
          input.environmentId === null
            ? [...input.settlementEnvironmentIds]
            : [input.environmentId],
        projectRefs: input.projectRefs,
        threadListView: input.threadListView,
      }),
    [input.environmentId, input.projectRefs, input.settlementEnvironmentIds, input.threadListView],
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes,
    expanded: input.settledShelfExpanded,
    visibleCount: input.searchQuery.trim().length === 0 ? input.settledLimit : 0,
  });
  const { isListed, unloadedCount } = olderSettledShelf;
  const layout = useMemo(
    () =>
      buildThreadListV2Items({
        pendingOrder: input.pendingOrder,
        threads: threads.filter((thread) => thread.archivedAt === null),
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        searchQuery: input.searchQuery,
        matchedThreadKeys: new Set(input.searchMatches.keys()),
        ...(input.projectTitleByKey === undefined
          ? {}
          : { projectTitleByKey: input.projectTitleByKey }),
        ...(input.environmentLabelById === undefined
          ? {}
          : { environmentLabelById: input.environmentLabelById }),
        settlementEnvironmentIds: input.settlementEnvironmentIds,
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
        settledLimit: input.settledLimit,
        now: layoutTime,
        workingShelfEnabled,
        workingShelfExpanded: input.workingShelfExpanded,
        inboxReturnAt: inbox.returnedAt,
        isWorking: inbox.isWorking,
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        settledShelfExpanded: input.settledShelfExpanded,
        selectedThreadKey: input.selectedThreadKey,
        isListedSettled: isListed,
        unloadedSettledCount: unloadedCount(threads.filter((thread) => thread.archivedAt === null)),
      }),
    [
      input.pendingOrder,
      threads,
      input.environmentId,
      input.projectRefs,
      input.searchQuery,
      input.searchMatches,
      input.projectTitleByKey,
      input.environmentLabelById,
      input.settlementEnvironmentIds,
      input.snoozeEnvironmentIds,
      input.queuedThreadKeys,
      input.settledLimit,
      layoutTime,
      workingShelfEnabled,
      input.workingShelfExpanded,
      inbox.returnedAt,
      inbox.isWorking,
      input.snoozedShelfExpanded,
      input.settledShelfExpanded,
      input.selectedThreadKey,
      isListed,
      unloadedCount,
    ],
  );
  // Only rank rows in the displayed scope; the action still plans keys against the full list.
  const { moveAvailability, orderedSections } = useMemo(() => {
    const visible = layout.items.flatMap((item) => (item.variant === "card" ? [item.thread] : []));
    const moveAvailability = new Map<string, ThreadMoveAvailability>();
    const orderedSections: Record<"pinned" | "active", ReadonlyArray<OrderRow>> = {
      pinned: [],
      active: [],
    };
    for (const section of ["pinned", "active"] as const) {
      if (section === "active" && workingShelfEnabled) continue;
      const sectionInput = {
        section,
        now: layoutTime,
        settlementEnvironmentIds: input.settlementEnvironmentIds,
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
      };
      const ordered = getThreadListV2OrderedSection({
        ...sectionInput,
        threads: visible,
        pendingOrder: input.pendingOrder,
      });
      orderedSections[section] = ordered;
      if (input.pendingOrder !== null || ordered.length < 2) continue;
      const availability = computeVisibleThreadMoveAvailability({
        allThreads: input.orderThreads,
        ordered: getThreadListV2OrderedSection({ ...sectionInput, threads: input.orderThreads }),
        visible: ordered,
        section,
        reorderableEnvironmentIds:
          section === "pinned" ? input.pinReorderEnvironmentIds : input.activeReorderEnvironmentIds,
      });
      for (const [key, move] of availability) moveAvailability.set(key, move);
    }
    return { moveAvailability, orderedSections };
  }, [
    layout.items,
    input.orderThreads,
    input.pendingOrder,
    input.pinReorderEnvironmentIds,
    input.activeReorderEnvironmentIds,
    layoutTime,
    input.settlementEnvironmentIds,
    input.snoozeEnvironmentIds,
    input.queuedThreadKeys,
    workingShelfEnabled,
  ]);
  const moveVisibleThread = useStableCallback(
    (thread: LayoutInput["threads"][number], direction: "up" | "down") => {
      const destination = adjacentThreadMoveDestination(
        orderedSections[thread.pinnedAt != null ? "pinned" : "active"],
        thread,
        direction,
      );
      if (destination !== null) return input.moveThread(thread, destination);
    },
  );
  useOlderSettledShelfGrowth(olderSettledShelf, layout.listedSettledThreads);
  const contentOnlyThreadKeys = useKeySet([...layout.contentOnlyThreadKeys].sort().join("\n"));
  const pendingTasks = useMemo(() => {
    const scopedProjectKeys =
      input.projectRefs == null
        ? null
        : new Set(
            input.projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)),
          );
    const searchQuery = input.searchQuery.trim().toLocaleLowerCase();
    return input.pendingTasks.filter(
      (pendingTask) =>
        (input.environmentId === null || pendingTask.environmentId === input.environmentId) &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(
            scopedProjectKey(pendingTask.environmentId, pendingTask.projectId),
          )) &&
        (searchQuery.length === 0 || pendingTask.title.toLocaleLowerCase().includes(searchQuery)),
    );
  }, [input.projectRefs, input.searchQuery, input.pendingTasks, input.environmentId]);
  const items = useMemo(
    () =>
      buildThreadListV2ListItems({
        items: layout.items,
        pendingTasks,
        workingCount: layout.workingCount,
        workingShelfExpanded: input.workingShelfExpanded,
        workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
        snoozedCount: layout.snoozedCount,
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
        settledCount: layout.settledCount,
        settledShelfExpanded: input.settledShelfExpanded,
        settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
        snoozeLabelNow: threadListMinute(input.now),
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
        moveAvailability,
        shelfPreferencesLoading: !input.shelfPreferencesLoaded,
        ...(input.collapsedThreadGroupKeys === undefined
          ? {}
          : { collapsedThreadGroupKeys: input.collapsedThreadGroupKeys }),
        resolve: messages,
      }),
    [
      layout,
      pendingTasks,
      input.workingShelfExpanded,
      input.snoozedShelfExpanded,
      input.settledShelfExpanded,
      input.now,
      input.snoozeEnvironmentIds,
      input.queuedThreadKeys,
      moveAvailability,
      input.shelfPreferencesLoaded,
      input.collapsedThreadGroupKeys,
      messages,
    ],
  );
  return { layout, items, contentOnlyThreadKeys, olderSettledShelf, moveVisibleThread };
}
