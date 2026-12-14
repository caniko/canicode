import { RegistryContext } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ProviderInteractionMode, RuntimeMode, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext, useLayoutEffect, type Dispatch, type SetStateAction } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { makeThreadErrorSetter } from "../ChatView.logic";
import type { ChatMessage } from "../../types";
import { useLoopModeStore } from "./loopModeStore";
import type { useLocalDispatchState } from "./useLocalDispatchState";
import type { useTimelineFollow } from "./useTimelineFollow";

type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;

interface LoopModeInput {
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly isSendBusy: boolean;
  readonly composerRef: ComposerHandleRef;
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
  readonly runtimeMode: RuntimeMode;
  readonly localCheckoutBranchMismatch: { readonly currentBranch: string } | null;
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly anchorNewTurn: ReturnType<typeof useTimelineFollow>["anchorNewTurn"];
  readonly persistThreadSettingsForNextTurn: (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }) => Promise<AtomCommandResult<void, unknown>>;
}

export const loopViewAtom = Atom.family((_threadKey: string) =>
  Atom.make<{ readonly read: () => LoopModeInput; readonly busy: boolean } | null>(null),
);

export function useLoopMode(input: LoopModeInput) {
  const { routeThreadKey, isSendBusy } = input;
  const loop = useLoopModeStore((state) => state.loops[routeThreadKey] ?? null);
  const stopLoop = () => useLoopModeStore.getState().disarm(routeThreadKey);
  const registry = useContext(RegistryContext);
  const read = useStableCallback(() => input);
  const captured = loop?.prompt != null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lend the coordinator this view's composer and optimistic UI only while the thread is mounted
  useLayoutEffect(() => {
    if (!captured) return;
    const atom = loopViewAtom(routeThreadKey);
    const view = { read, busy: isSendBusy };
    registry.set(atom, view);
    return () => {
      if (registry.get(atom) === view) registry.set(atom, null);
    };
  }, [captured, isSendBusy, read, registry, routeThreadKey]);

  return { loop, stopLoop };
}
