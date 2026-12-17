import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadStructureThread } from "@t3tools/client-runtime/state/shell";
import {
  deriveLatestThreadRun,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext, useEffect } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { newMessageId } from "../../lib/utils";
import { derivePhase } from "../../session-logic";
import { useAutopilotOwnership } from "../../state/autopilot";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadStatus,
} from "../../state/entities";
import { readEnvironmentProviders, useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import {
  formatOutgoingPrompt,
  getAntigravitySendBlockReason,
  withMessageContext,
} from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { draftSendInFlightAtom, draftSendState } from "./chatViewSend";
import { getComposerProviderState } from "./composerProviderState";
import {
  decideLoopAction,
  loopFinishedTitle,
  type LoopPrompt,
  type LoopState,
} from "./loopMode.logic";
import { useLoopModeStore } from "./loopModeStore";
import { loopViewAtom } from "./useLoopMode";

function backgroundSendContext(ref: ScopedThreadRef, thread: ThreadStructureThread) {
  const selection = thread.modelSelection;
  const provider = readEnvironmentProviders(ref.environmentId)?.find(
    (entry) => entry.instanceId === selection.instanceId,
  );
  if (
    !provider?.enabled ||
    provider.availability === "unavailable" ||
    getAntigravitySendBlockReason(provider, selection.model)
  )
    return null;
  return {
    providerAvailable: true,
    selectedProvider: provider.driver,
    selectedModel: selection.model,
    selectedProviderModels: provider.models,
    selectedPromptEffort: getComposerProviderState({
      provider: provider.driver,
      model: selection.model,
      models: provider.models,
      modelOptions: selection.options,
    }).promptEffort,
    selectedModelSelection: selection,
  };
}

function LoopRunner({ threadRef, loop }: { threadRef: ScopedThreadRef; loop: LoopState }) {
  const { environmentId, threadId } = threadRef;
  const key = scopedThreadKey(threadRef);
  const registry = useContext(RegistryContext);
  const gt = useGT();
  const viewAtom = loopViewAtom(key);
  const view = useAtomValue(viewAtom);
  const sending = useAtomValue(draftSendInFlightAtom(key));
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const ownership = useAutopilotOwnership(environmentId, threadId);
  // Capture precedes draft creation. Subscribing before the shell arrives would report it missing.
  const draft = useComposerDraftStore((store) => store.getDraftSessionByRef(threadRef) !== null);
  const shell = useQuietThreadShell(loop.prompt && draft ? threadRef : null);
  const detailRef = !loop.prompt || (draft && !shell) ? null : threadRef;
  const status = useThreadStatus(detailRef);
  const projection = useQuietThreadProjection(detailRef)?.projection;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const setInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });

  const resend = useStableCallback(async (prompt: LoopPrompt, thread: ThreadStructureThread) => {
    const ui = registry.get(viewAtom)?.read();
    const sendCtx =
      ui?.composerRef.current?.getSendContext() ?? backgroundSendContext(threadRef, thread);
    if (!sendCtx?.providerAvailable) {
      useLoopModeStore.getState().disarm(key);
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Loop stopped`,
          description: gt`The provider is not available.`,
        }),
      );
      return;
    }
    const messageId = newMessageId();
    const createdAt = new Date().toISOString();
    const text = formatOutgoingPrompt({
      provider: sendCtx.selectedProvider,
      model: sendCtx.selectedModel,
      models: sendCtx.selectedProviderModels,
      effort: sendCtx.selectedPromptEffort,
      text: prompt.text,
    });
    const message = withMessageContext({ text, context: prompt.context });
    const { sendInFlight } = draftSendState(key);
    sendInFlight.current = true;
    ui?.beginLocalDispatch({ preparingWorktree: false });
    ui?.setThreadError(threadId, null);
    ui?.anchorNewTurn(key, messageId);
    ui?.setOptimisticUserMessages((existing) => [
      ...existing,
      {
        id: messageId,
        role: "user",
        ...message,
        runId: null,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      },
    ]);

    const runtimeMode = ui?.runtimeMode ?? thread.runtimeMode;
    const interactionMode = DEFAULT_INTERACTION_MODE;
    const settings = ui
      ? await ui.persistThreadSettingsForNextTurn({
          threadId,
          createdAt,
          ...(ui.localCheckoutBranchMismatch
            ? { branch: ui.localCheckoutBranchMismatch.currentBranch }
            : {}),
          runtimeMode,
          interactionMode,
        })
      : thread.interactionMode !== interactionMode
        ? await setInteractionMode({
            environmentId,
            input: { threadId, createdAt, interactionMode },
          })
        : null;
    const result =
      useLoopModeStore.getState().loops[key]?.prompt !== prompt
        ? null
        : settings?._tag === "Failure"
          ? settings
          : await startTurn({
              environmentId,
              input: {
                threadId,
                message: { messageId, role: "user", attachments: [], ...message },
                modelSelection: sendCtx.selectedModelSelection,
                titleSeed: thread.title,
                runtimeMode,
                interactionMode,
                createdAt,
              },
            });
    sendInFlight.current = false;
    const stillMounted = ui?.currentRouteThreadKeyRef.current === key;
    if (stillMounted) ui.resetLocalDispatch();
    if (result?._tag === "Success") return;
    if (stillMounted) {
      ui.setOptimisticUserMessages((existing) =>
        existing.filter((entry) => entry.id !== messageId),
      );
    }
    if (result === null) return;
    const store = useLoopModeStore.getState();
    if (store.loops[key]?.prompt === prompt) store.disarm(key);
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const description = error instanceof Error ? error.message : gt`Failed to repeat loop.`;
      if (stillMounted) {
        ui.setThreadError(threadId, description);
      } else {
        toastManager.add(
          stackedThreadToast({ type: "error", title: gt`Loop stopped`, description }),
        );
      }
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a server run can finish offscreen or before the preceding send settles
  useEffect(() => {
    const store = useLoopModeStore.getState();
    if (store.loops[key] !== loop) return;
    if (ownership === "owned") return store.disarm(key);
    if (!loop.prompt || ownership === "checking") return;
    if (status === "deleted") return store.disarm(key);
    if (status !== "live" || !projection) return;
    const { thread } = projection;
    if (thread.archivedAt !== null || thread.deletedAt !== null) return store.disarm(key);
    const latest = deriveLatestThreadRun(projection);
    if (!latest || latest.runId === loop.lastHandledRunId) return;
    const run = projection.runs.findLast((candidate) => candidate.id === latest.runId);
    if (!run) return;
    const pending = run.status === "completed" ? derivePendingThreadRequests(projection) : null;
    const action = decideLoopAction({
      loop,
      latestRun: run,
      latestRunIsAutopilot: run.autopilotShiftId !== undefined,
      hasPendingRequest:
        pending !== null && (pending.approvals.length > 0 || pending.userInputs.length > 0),
    });
    if (action.type === "disarm") return store.disarm(key);
    if (action.type === "finish") {
      store.disarm(key);
      toastManager.add(
        stackedThreadToast({ type: "success", title: loopFinishedTitle(loop.iteration) }),
      );
      return;
    }
    if (
      action.type !== "resend" ||
      !connected ||
      !canOperate ||
      view?.busy ||
      sending ||
      draftSendState(key).sendInFlight.current ||
      derivePhase(deriveThreadStructureRuntime(projection)) === "connecting"
    ) {
      return;
    }
    store.advance(key, run.id);
    void resend(loop.prompt, thread);
  }, [canOperate, connected, key, loop, ownership, projection, resend, sending, status, view]);
  return null;
}

export function LoopModeCoordinator() {
  const loops = useLoopModeStore((state) => state.loops);
  return Object.entries(loops).map(([key, loop]) => {
    const threadRef = parseScopedThreadKey(key);
    return threadRef && <LoopRunner key={key} threadRef={threadRef} loop={loop} />;
  });
}
