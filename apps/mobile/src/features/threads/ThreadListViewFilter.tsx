import { useAtom } from "@effect/atom-react";
import {
  paperclipNeedsAttention,
  threadInListView,
  type EnvironmentThreadShell,
  type ThreadListView,
} from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";

const threadListViewAtom = Atom.make<ThreadListView>("threads");

export function useThreadListView(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  reveal?: ScopedThreadRef | null,
) {
  const [view, setView] = useAtom(threadListViewAtom);
  return {
    view,
    setView,
    threads:
      view === "all"
        ? threads
        : threads.filter(
            (thread) =>
              (reveal != null &&
                thread.environmentId === reveal.environmentId &&
                thread.id === reveal.threadId) ||
              threadInListView(thread, view),
          ),
    paperclipAttention: threads.reduce(
      (count, thread) => count + Number(paperclipNeedsAttention(thread)),
      0,
    ),
  };
}

export function ThreadListViewFilter({
  view,
  onChange,
  paperclipAttention,
}: {
  readonly view: ThreadListView;
  readonly onChange: (view: ThreadListView) => void;
  readonly paperclipAttention: number;
}) {
  const gt = useGT();
  const labels = {
    threads: gt`Threads`,
    paperclip:
      paperclipAttention > 0 ? gt`Paperclip (${{ count: paperclipAttention }})` : gt`Paperclip`,
    all: gt`All threads`,
  };
  const label =
    view !== "paperclip" && paperclipAttention > 0
      ? gt`${{ view: labels[view] }} · ${{ attention: labels.paperclip }}`
      : labels[view];
  return (
    <View className="flex-row px-5 py-2">
      <ListFilterMenu
        label={label}
        accessibilityLabel={gt`Thread list: ${{ view: label }}`}
        active={view !== "threads"}
        actions={(["threads", "paperclip", "all"] as const).map((id) => ({
          id,
          title: labels[id],
          state: id === view ? "on" : "off",
        }))}
        onSelect={(id) => {
          if (id === "threads" || id === "paperclip" || id === "all") onChange(id);
        }}
      />
    </View>
  );
}
