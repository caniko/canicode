import { Atom } from "effect/reactivity";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { readPreferences, savePreferences } from "../../state/preferences.ts";
import type { Preferences } from "../../state/preferences.logic.ts";
import { appAtomRegistry } from "../../state/registry.ts";

export const homeRevealAtom = Atom.make({
  revision: 0,
  thread: null as ScopedThreadRef | null,
}).pipe(Atom.keepAlive);

export function clearHomeThreadReveal(keep?: ScopedThreadRef) {
  appAtomRegistry.update(homeRevealAtom, (reveal) =>
    reveal.thread === null ||
    (keep !== undefined &&
      reveal.thread.environmentId === keep.environmentId &&
      reveal.thread.threadId === keep.threadId)
      ? reveal
      : { ...reveal, thread: null },
  );
}

export function saveHomeListFilters(patch: Partial<Preferences["threadListFilters"]>) {
  clearHomeThreadReveal();
  void savePreferences({
    threadListFilters: { ...readPreferences().threadListFilters, ...patch },
  });
}

export function requestRevealHomeThread(thread: ScopedThreadRef) {
  appAtomRegistry.update(homeRevealAtom, ({ revision }) => ({ revision: revision + 1, thread }));
}
