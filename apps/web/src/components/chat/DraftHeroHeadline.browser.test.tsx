import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  ProjectId,
  ProviderInstanceId,
  WS_METHODS,
  type AutopilotStart,
  type AutopilotSnapshot,
  type AutopilotReviewUpdate,
  type AutopilotControl,
  type ThreadId,
} from "@t3tools/contracts";
import { useLoopModeStore } from "./loopModeStore";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { pendingScopedWritesAtom } from "~/components/settings/scopedSettings";
import { installChatRouteCommands } from "~/shortcuts/chatRouteCommands";
import {
  ENVIRONMENT_ID,
  CODEX_PROVIDER,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  threadWithHistory,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("starting without a project moves focus to the newly mounted No project trigger", async () => {
  const scratchProjectId = ProjectId.make("project-scratch");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: scratchProjectId, title: "scratch" }],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchProjectId }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${emptyDraft}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const startScratchButton = page.getByRole("button", { name: "or start without a project" });
  await expect.element(startScratchButton).toBeVisible();
  startScratchButton.element().focus();
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }))
    .toBeVisible();
  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toBe("No project");
    expect(document.activeElement).toBe(trigger);
  });
});

it.each([390, 1440])(
  "keeps a review across navigation and starts only the chosen workers at %i px",
  async (width) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 844);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const worker = threadWithHistory(`manual-${width}`, 1);
    const omp = ProviderInstanceId.make("ohmypi");
    const other = threadWithHistory(`second-${width}`, 1, { instanceId: omp, model: "gpt-5.4" });
    using _environment = installFakeEnvironment([worker, other], {
      acceptCommands: true,
      providers: [CODEX_PROVIDER, { ...CODEX_PROVIDER, driver: "ohmypi", instanceId: omp }],
      autopilot: true,
    });
    const reviews: ThreadId[] = [];
    const starts: AutopilotStart[] = [];
    using resources = new DisposableStack();
    const registry = resources.adopt(AtomRegistry.make(), (value) => value.dispose());
    const shift = Atom.make<AutopilotSnapshot | null>(null).pipe(Atom.keepAlive);
    const analysis = Atom.make<AutopilotReviewUpdate | null>(null).pipe(Atom.keepAlive);
    using _status = answerRpc(WS_METHODS.autopilotSubscribe, () =>
      AtomRegistry.toStream(registry, shift),
    );
    using _progress = answerRpc(WS_METHODS.autopilotReviewSubscribe, () =>
      AtomRegistry.toStream(registry, analysis),
    );
    using _review = answerRpc(
      WS_METHODS.autopilotReview,
      ({ threadId }: { threadId: ThreadId }) => {
        reviews.push(threadId);
        registry.set(analysis, {
          reviewId: "test",
          offset: 0,
          status: "running",
          rows: [
            {
              threadId: worker.id,
              title: worker.title,
              projectId: PROJECT_ID,
              runtimeMode: "full-access",
              total: 2,
              expectedRunId: worker.runs[0]!.id,
              action: "continue",
              reason: "One check remains.",
              next: "Verify offline recovery",
            },
          ],
        });
        return Effect.void;
      },
    );
    using _start = answerRpc(WS_METHODS.autopilotStart, (input: AutopilotStart) => {
      starts.push(input);
      const state: AutopilotSnapshot = {
        shiftId: input.shiftId,
        startedAt: "2026-01-01T00:00:00.000Z",
        deadline: null,
        status: "running",
        concurrency: input.concurrency,
        closedBy: null,
        finishedAt: null,
        members: input.members.map((member) => ({
          ...member,
          status: "ready",
          turns: 0,
          runId: null,
          checkpoint: null,
          reason: null,
        })),
      };
      registry.set(shift, state);
      return Effect.succeed(state);
    });
    const added: AutopilotControl[] = [];
    using _control = answerRpc(WS_METHODS.autopilotControl, (input: AutopilotControl) => {
      added.push(input);
      const current = registry.get(shift)!;
      if (input.action !== "add") throw new Error(input.action);
      const state = {
        ...current,
        members: [...current.members, { ...current.members[0]!, ...input.members[0]! }],
      };
      registry.set(shift, state);
      return Effect.succeed(state);
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
    );
    await router.load();
    resources.defer(installChatRouteCommands(router));
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect
      .element(page.getByText(`Answer 0 for manual-${width}.`, { exact: false }).first())
      .toBeVisible();
    await userEvent.keyboard("{Control>}{Shift>}N{/Shift}{/Control}");
    await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
    await page.getByRole("combobox", { name: "Thread type" }).click();
    await page.getByRole("option", { name: "Autopilot" }).click();
    const review = page.getByRole("button", { name: "Review all unsettled threads" });
    await expect.element(review).toBeEnabled();
    const choose = page.getByRole("button", { name: "Choose threads" });
    await expect.element(choose).toBeEnabled();
    await choose.click();
    await expect
      .element(page.getByRole("checkbox", { name: new RegExp(worker.title) }))
      .toBeVisible();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    const command = dispatchedCommands().find((cmd) => cmd.type === "thread.create");
    expect(command?.threadKind).toBe("autopilot");
    expect(reviews).toEqual([]);
    await review.click();
    const configure = page.getByRole("button", { name: "Configure shift (1)" });
    await expect.element(configure).toBeVisible();
    await expect.element(page.getByText("1 of 2 reviewed")).toBeVisible();
    await page.getByRole("link", { name: worker.title }).last().click();
    await vi.waitFor(() => expect(router.state.location.pathname).toContain(worker.id));
    await router.navigate({ to: "/agents", search: {} });
    await page.getByRole("button", { name: /Autopilot.*1 of 2 reviewed/ }).click();
    await expect.element(configure).toBeVisible();
    expect(reviews).toEqual([command!.threadId]);
    await expect.element(page.getByRole("button", { name: "Cancel review" })).toBeVisible();
    await choose.click();
    await page.getByRole("checkbox", { name: new RegExp(worker.title) }).click();
    await page.getByRole("searchbox", { name: "Search threads" }).fill(other.title);
    await expect
      .element(page.getByRole("checkbox", { name: new RegExp(other.title) }))
      .not.toBeChecked();
    await configure.click();
    expect(page.getByRole("dialog").getByRole("textbox").elements()).toHaveLength(0);
    const start = page.getByRole("button", { name: "Start Autopilot" });
    await expect.element(start).toBeDisabled();
    await page.getByRole("checkbox", { name: "No time limit" }).click();
    await page.getByRole("checkbox", { name: /full access/ }).click();
    await expect.element(start).toBeEnabled();
    expect(starts).toEqual([]);
    await start.click();
    await vi.waitFor(() =>
      expect(starts).toMatchObject([
        {
          durationMinutes: null,
          scope: "thread",
          members: [{ threadId: worker.id }],
        },
      ]),
    );
    await expect.element(page.getByText("Not started", { exact: false }).first()).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Cancel review" })).toBeVisible();
    const progress = registry.get(analysis)!;
    registry.set(analysis, {
      ...progress,
      status: "complete",
      offset: 1,
      rows: [
        {
          ...progress.rows[0]!,
          threadId: other.id,
          title: other.title,
          expectedRunId: other.runs[0]!.id,
        },
      ],
    });
    await expect.element(page.getByText("2 of 2 reviewed")).toBeVisible();
    expect(added).toEqual([]);
    await page.getByRole("link", { name: other.title }).last().click();
    const plan = page.getByRole("button", { name: "Plan mode" });
    if (width === 1440) await expect.element(plan.first()).toBeVisible();
    const otherRef = scopeThreadRef(ENVIRONMENT_ID, other.id);
    const key = scopedThreadKey(otherRef);
    useLoopModeStore.getState().setRuns(key, 3);
    using _loop = { [Symbol.dispose]: () => useLoopModeStore.getState().disarm(key) };
    await page.getByRole("button", { name: `Thread actions for ${other.title}` }).click();
    await page.getByText("Add to Autopilot…", { exact: true }).click();
    const modal = page.getByRole("dialog");
    const add = modal.getByRole("button", { name: "Add to Autopilot" });
    await expect.element(add).toBeDisabled();
    await modal.getByRole("checkbox", { name: /full access/ }).click();
    await add.click();
    await vi.waitFor(() =>
      expect(added).toMatchObject([
        { action: "add", shiftId: starts[0]!.shiftId, members: [{ threadId: other.id }] },
      ]),
    );
    await vi.waitFor(() => expect(useLoopModeStore.getState().loops[key]).toBeUndefined());
    expect(starts).toHaveLength(1);
    await modal.getByRole("link", { name: other.title }).click();
    await expect
      .element(page.getByText(`Answer 0 for second-${width}.`, { exact: false }).first())
      .toBeVisible();
    if (width === 1440) {
      await expect
        .element(page.getByRole("button", { name: "Autopilot", exact: true }).first())
        .toBeVisible();
      expect(page.getByRole("button", { name: "Loop", exact: true }).elements()).toHaveLength(0);
      expect(plan.elements()).toHaveLength(0);
    } else {
      await page.getByRole("button", { name: "Expand composer" }).click();
    }
    await page.getByTestId("composer-editor").click();
    await userEvent.keyboard("/loop 3{Enter}");
    await expect
      .element(page.getByText("Loop is unavailable while Autopilot manages this thread.").first())
      .toBeVisible();
    expect(useLoopModeStore.getState().loops[key]).toBeUndefined();
    registry.set(shift, { ...registry.get(shift)!, status: "finished" });
    if (width === 1440) {
      await expect
        .element(page.getByRole("button", { name: "Loop", exact: true }).first())
        .toBeVisible();
      await expect.element(plan.first()).toBeVisible();
    }
  },
);

it.each([390, 1440])(
  "saves the Autopilot prompt and both role models independently at %i px",
  async (width) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 844);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    using _environment = installFakeEnvironment([], {
      autopilot: true,
      settings: {
        autopilotOrchestratorModelSelection: { instanceId: "codex", model: "gpt-5.5" },
        autopilotSuborchestratorModelSelection: { instanceId: "codex", model: "gpt-5.4" },
      },
    });
    using cleanup = new DisposableStack();
    cleanup.defer(() => appAtomRegistry.set(pendingScopedWritesAtom, []));
    const writes: ServerSettingsPatch[] = [];
    using _update = answerRpc(
      WS_METHODS.serverUpdateSettings,
      ({ patch }: { patch: ServerSettingsPatch }) => {
        writes.push(patch);
        return Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...patch });
      },
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/threads"] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const prompt = page.getByRole("textbox", { name: "Autopilot system prompt" });
    await expect.element(prompt).toHaveValue(DEFAULT_SERVER_SETTINGS.autopilotSystemPrompt);
    await expect
      .element(page.getByRole("button", { name: "Orchestrator model", exact: true }))
      .toHaveTextContent("GPT-5.5");
    await expect
      .element(page.getByRole("button", { name: "Suborchestrator model", exact: true }))
      .toHaveTextContent("GPT-5.4");
    const section = prompt.element().closest("section")!;
    section.scrollIntoView({ block: "center" });
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    await prompt.fill("   ");
    await userEvent.tab();
    expect(writes).toEqual([]);
    await prompt.fill("  Review with evidence.  ");
    await userEvent.tab();
    await vi.waitFor(() =>
      expect(writes).toEqual([{ autopilotSystemPrompt: "Review with evidence." }]),
    );
    await page.getByRole("button", { name: "Reset Suborchestrator model" }).click();
    await vi.waitFor(() =>
      expect(writes[1]).toEqual({ autopilotSuborchestratorModelSelection: null }),
    );
    await expect
      .element(page.getByRole("button", { name: "Orchestrator model", exact: true }))
      .toHaveTextContent("GPT-5.5");
    await expect
      .element(page.getByRole("button", { name: "Suborchestrator model", exact: true }))
      .toHaveTextContent("Same as orchestrator");
    await page.getByRole("button", { name: "Orchestrator model", exact: true }).click();
    const primaryOption = page.getByRole("option", { name: /GPT-5\.4/ });
    await primaryOption.click();
    await vi.waitFor(() =>
      expect(writes[2]).toMatchObject({
        autopilotOrchestratorModelSelection: { instanceId: "codex", model: "gpt-5.4" },
      }),
    );
    await expect.element(primaryOption).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Suborchestrator model", exact: true }).click();
    await page.getByRole("option", { name: /GPT-5\.5/ }).click();
    await vi.waitFor(() =>
      expect(writes[3]).toMatchObject({
        autopilotSuborchestratorModelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    );
  },
);
