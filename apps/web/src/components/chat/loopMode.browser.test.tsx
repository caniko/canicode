import { EnvironmentId, MessageId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { createModelSelection } from "@t3tools/shared/model";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { LoopModeCoordinator } from "./LoopModeCoordinator";
import { ComposerLoopControl } from "./ComposerLoopControl";
import { loopNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";
import { useLoopMode } from "./useLoopMode";
import { useLoopModeStore } from "./loopModeStore";

const state = vi.hoisted(() => ({
  startTurn: vi.fn(),
  ownership: vi.fn<() => "free" | "checking" | "owned">(),
  threads: new Map<ThreadId, Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>>(),
}));

vi.mock(import("../../state/autopilot"), async (original) => ({
  ...(await original()),
  useAutopilotOwnership: state.ownership,
}));

vi.mock(import("../../state/threads"), async (original) => {
  // The mock is hoisted before this file's static imports.
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms((_, id) => {
      let thread = state.threads.get(id);
      if (!thread) {
        thread = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
          AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
        );
        state.threads.set(id, thread);
      }
      return thread;
    }),
  };
});

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => [environmentId],
  readEnvironmentProviders: () =>
    [{ instanceId: "codex", driver: "codex", enabled: true, models: [] }] as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => state.startTurn) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("loop-thread");
const threadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
const composerRef = {
  current: {
    getSendContext: () => ({
      providerAvailable: true,
      selectedProvider: "codex",
      selectedModel: "gpt-5",
      selectedProviderModels: [],
      selectedPromptEffort: null,
      selectedModelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
      interactionMode: "default",
    }),
  },
} as unknown as ComposerHandleRef;

function publishRun(
  id: string,
  status: "running" | "completed",
  target = threadId,
  sync: "cached" | "live" = "live",
) {
  const projection = makeThreadProjectionFixture();
  const { createdAt, providerInstanceId, modelSelection } = projection.thread;
  return act(() => {
    appAtomRegistry.set(
      state.threads.get(target)!,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        status: sync,
        data: Option.some({
          ...projection,
          thread: { ...projection.thread, id: target },
          runs: [
            {
              id: RunId.make(id),
              threadId: target,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message-${id}`),
              rootNodeId: null,
              activeAttemptId: null,
              status,
              requestedAt: createdAt,
              startedAt: createdAt,
              completedAt: status === "completed" ? createdAt : null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
        }),
      }),
    );
  });
}

function Harness({ selected = threadKey }: { selected?: string }) {
  return (
    <AppAtomRegistryProvider>
      <LoopModeCoordinator />
      <Chat threadKey={selected} />
    </AppAtomRegistryProvider>
  );
}

function Chat({ threadKey }: { threadKey: string }) {
  const { loop, stopLoop } = useLoopMode({
    routeThreadKey: threadKey,
    currentRouteThreadKeyRef: { current: threadKey },
    isSendBusy: false,
    composerRef,
    beginLocalDispatch: vi.fn(),
    resetLocalDispatch: vi.fn(),
    runtimeMode: "full-access",
    localCheckoutBranchMismatch: null,
    setOptimisticUserMessages: vi.fn(),
    setThreadError: vi.fn(),
    anchorNewTurn: vi.fn(),
    persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
  });
  return (
    <>
      <ComposerLoopControl threadKey={threadKey} />
      <ThreadNow
        attention={null}
        work={null}
        goal={null}
        loop={loop ? loopNowItem({ threadKey, loop, onStop: stopLoop }) : null}
      />
    </>
  );
}

function setup() {
  state.ownership.mockReturnValue("free");
  state.startTurn.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  for (const atom of state.threads.values()) {
    appAtomRegistry.set(atom, AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE));
  }
  useLoopModeStore.setState({ loops: {} });
}

const sendFirstMessage = () =>
  act(async () => {
    useLoopModeStore
      .getState()
      .capture(
        threadKey,
        { text: "check the build\nthen report", context: { version: 1, records: [] } },
        "run-0",
      );
  });

it("repeats the prompt after each completed run, then finishes", async () => {
  setup();
  // The harness has no routes or links.
  await using _screen = await render(<Harness />, { router: false });

  await userEvent.click(page.getByRole("button", { name: "Loop" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "3 times" }));
  await expect
    .element(page.getByRole("button", { name: "Loop ×3" }))
    .toHaveAttribute("aria-pressed", "true");

  await sendFirstMessage();
  await publishRun("run-1", "running");
  await expect.element(page.getByText(/Loop · run 1 of 3/)).toBeVisible();
  await expect.element(page.getByText(/check the build/)).toBeVisible();
  expect(state.startTurn).not.toHaveBeenCalled();

  await publishRun("run-1", "completed");
  await vi.waitFor(() => expect(state.startTurn).toHaveBeenCalledTimes(1));
  expect(state.startTurn.mock.calls[0]?.[0].input.modelSelection.model).toBe("gpt-5");
  await publishRun("run-2", "completed");
  await vi.waitFor(() => expect(state.startTurn).toHaveBeenCalledTimes(2));
  await expect.element(page.getByText(/Loop · run 3 of 3/)).toBeVisible();
  expect(state.startTurn.mock.calls.map(([call]) => call.input.message.text)).toEqual([
    "check the build\nthen report",
    "check the build\nthen report",
  ]);

  await publishRun("run-3", "completed");
  await expect.element(page.getByText(/Loop · run 3 of 3/)).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Loop" })).toBeVisible();
  expect(state.startTurn).toHaveBeenCalledTimes(2);
});

it("changes future runs without replacing the prompt or interrupting the current run", async () => {
  setup();
  // The harness has no routes or links.
  await using _screen = await render(<Harness />, { router: false });
  await page.getByRole("button", { name: "Loop" }).click();
  await page.getByRole("menuitemradio", { name: "3 times" }).click();
  await sendFirstMessage();
  await publishRun("run-1", "completed");
  await vi.waitFor(() => expect(state.startTurn).toHaveBeenCalledTimes(1));
  await publishRun("run-2", "running");
  await page.getByRole("button", { name: "Loop ×3" }).click();
  await page.getByRole("menuitemradio", { name: "5 more runs" }).click();
  await expect.element(page.getByText(/Loop · run 2 of 7/)).toBeVisible();
  await page.getByRole("button", { name: "Loop ×7" }).click();
  await expect
    .element(page.getByRole("menuitemradio", { name: "5 more runs" }))
    .toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: "Until stopped" }).click();
  await expect.element(page.getByRole("button", { name: "Loop ∞" })).toBeVisible();

  const edit = page.getByRole("button", { name: "Edit loop" });
  const field = page.getByRole("textbox", { name: /Runs after this one/ });
  const save = page.getByRole("button", { name: "Save" });
  await edit.click();
  await field.fill("1");
  await save.click();
  await expect.element(page.getByText(/Loop · run 2 of 3/)).toBeVisible();
  expect(state.startTurn).toHaveBeenCalledTimes(1);

  await publishRun("run-2", "completed");
  await vi.waitFor(() => expect(state.startTurn).toHaveBeenCalledTimes(2));
  expect(state.startTurn.mock.calls[1]?.[0].input.message).toMatchObject({
    text: "check the build\nthen report",
    context: { version: 1, records: [] },
  });
  await publishRun("run-3", "running");
  await edit.click();
  await expect.element(field).toHaveValue("0");
  await field.fill("2");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(/Loop · run 3 of 5/)).toBeVisible();

  await edit.click();
  await field.fill("0");
  await publishRun("run-3", "completed");
  await vi.waitFor(() => expect(state.startTurn).toHaveBeenCalledTimes(3));
  await save.click();
  await expect.element(page.getByText(/Loop · run 4 of 4/)).toBeVisible();
  await edit.click();
  await expect.element(field).toHaveValue("0");
  await publishRun("run-4", "completed");
  await expect.element(edit).not.toBeInTheDocument();
  await expect.element(field).not.toBeInTheDocument();
  expect(state.startTurn).toHaveBeenCalledTimes(3);
});

it("stops repeating when the loop is stopped", async () => {
  setup();
  // The harness has no routes or links.
  await using _screen = await render(<Harness />, { router: false });

  await userEvent.click(page.getByRole("button", { name: "Loop" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Until stopped" }));
  await expect.element(page.getByRole("button", { name: "Loop ∞" })).toBeVisible();

  await sendFirstMessage();
  await publishRun("run-1", "running");
  await expect.element(page.getByText(/Loop · run 1/)).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Stop loop" }));
  await expect.element(page.getByText(/Loop · run 1/)).not.toBeInTheDocument();

  await publishRun("run-1", "completed");
  expect(state.startTurn).not.toHaveBeenCalled();
});

it("waits for Autopilot ownership and drops loops even before the first prompt", async () => {
  setup();
  const store = useLoopModeStore.getState();
  store.setRuns(threadKey, 2);
  state.ownership.mockReturnValue("checking");
  await using _screen = await render(<Harness />, { router: false });
  await sendFirstMessage();
  await publishRun("completed-before-ownership", "completed");
  expect(state.startTurn).not.toHaveBeenCalled();
  state.ownership.mockReturnValue("owned");
  const other = scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("other")));
  await act(() => store.setRuns(other, 2));
  expect(useLoopModeStore.getState().loops).toEqual({});
  expect(state.startTurn).not.toHaveBeenCalled();
});

it("advances two background loops independently without replaying a completion on return", async () => {
  setup();
  const secondId = ThreadId.make("second");
  const second = scopedThreadKey(scopeThreadRef(environmentId, secondId));
  const other = scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("other")));
  const store = useLoopModeStore.getState();
  store.setRuns(threadKey, 3);
  store.setRuns(second, 2);
  // The harness has no routes or links.
  await using screen = await render(<Harness />, { router: false });
  await sendFirstMessage();
  await publishRun("a1", "running");
  await screen.rerender(<Harness selected={second} />);
  await act(() => store.capture(second, { text: "second prompt", context: undefined }, null));
  await publishRun("b1", "running", secondId);
  await screen.rerender(<Harness selected={other} />);

  const firstSend = Promise.withResolvers<AsyncResult.AsyncResult<void>>();
  state.startTurn.mockReturnValueOnce(firstSend.promise);
  await publishRun("a1", "completed", threadId, "cached");
  expect(state.startTurn).not.toHaveBeenCalled();
  await publishRun("a1", "completed");
  await publishRun("a2", "completed");
  await publishRun("b1", "completed", secondId);
  expect(state.startTurn.mock.calls.map(([call]) => call.input.threadId)).toEqual([
    threadId,
    secondId,
  ]);
  await act(() => firstSend.resolve(AsyncResult.success(undefined)));
  await vi.waitFor(() => expect(state.startTurn).toHaveBeenCalledTimes(3));
  expect(
    state.startTurn.mock.calls.map(([call]) => [
      call.input.threadId,
      call.input.message.text,
      call.input.modelSelection.model,
    ]),
  ).toEqual([
    [threadId, "check the build\nthen report", "gpt-5.4"],
    [secondId, "second prompt", "gpt-5.4"],
    [threadId, "check the build\nthen report", "gpt-5.4"],
  ]);
  await screen.rerender(<Harness />);
  await publishRun("a2", "completed");
  await expect.element(page.getByText(/Loop · run 3 of 3/)).toBeVisible();
  await publishRun("a3", "completed");
  await publishRun("b2", "completed", secondId);
  expect(useLoopModeStore.getState().loops).toEqual({});
  expect(state.startTurn).toHaveBeenCalledTimes(3);
});
