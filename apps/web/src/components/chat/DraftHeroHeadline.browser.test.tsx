import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ProjectId, WS_METHODS, type AutopilotStart, type ThreadId } from "@t3tools/contracts";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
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
  "creates an Autopilot thread, reopens its review and starts only on confirmation at %i px",
  async (width) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 844);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const worker = threadWithHistory(`manual-${width}`, 1);
    using _environment = installFakeEnvironment([worker], {
      acceptCommands: true,
      autopilot: true,
    });
    const reviews: ThreadId[] = [];
    const starts: AutopilotStart[] = [];
    using _status = answerRpc(WS_METHODS.autopilotSubscribe, () =>
      Stream.make(null).pipe(Stream.concat(Stream.never)),
    );
    using _review = answerRpc(
      WS_METHODS.autopilotReview,
      ({ threadId }: { threadId: ThreadId }) => {
        reviews.push(threadId);
        return Stream.make({
          threadId: worker.id,
          title: worker.title,
          projectId: PROJECT_ID,
          runtimeMode: "full-access",
          total: 1,
          expectedRunId: worker.runs[0]!.id,
          action: "continue",
          reason: "One check remains.",
          next: "Verify offline recovery",
        });
      },
    );
    using _start = answerRpc(WS_METHODS.autopilotStart, (input: AutopilotStart) => {
      starts.push(input);
      return Effect.succeed({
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
      });
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
    );
    await router.load();
    using shortcuts = new DisposableStack();
    shortcuts.defer(installChatRouteCommands(router));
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
    const command = dispatchedCommands().find((cmd) => cmd.type === "thread.create");
    expect(command?.threadKind).toBe("autopilot");
    expect(reviews).toEqual([]);
    await review.click();
    const configure = page.getByRole("button", { name: "Configure shift (1)" });
    await expect.element(configure).toBeVisible();
    await page.getByRole("link", { name: worker.title }).last().click();
    await vi.waitFor(() => expect(router.state.location.pathname).toContain(worker.id));
    router.history.back();
    await expect.element(configure).toBeVisible();
    expect(reviews).toEqual([command!.threadId]);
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
