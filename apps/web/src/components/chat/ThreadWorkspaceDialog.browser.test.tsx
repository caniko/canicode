import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { retainThreadOverlaysForThread } from "./threadOverlayRetention";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import {
  clearFailedThreadWorkspaceMove,
  closeThreadWorkspaceDialog,
  openBulkThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  readFailedThreadWorkspaceMove,
  threadWorkspaceDialogAtom,
} from "../../state/threadWorkspace";
import { makeThreadFixture } from "../../test-fixtures";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useUiStateStore } from "../../uiStateStore";
import { ThreadWorkspaceDialogHost } from "./ThreadWorkspaceDialog";

const fixture = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  groups: [] as SidebarProjectSnapshot[],
  shellAtom: undefined as Atom.Writable<ReadonlyMap<ThreadId, EnvironmentThreadShell>> | undefined,
  move: vi.fn<
    (request: {
      environmentId: EnvironmentId;
      input: { threadId: ThreadId; target: ThreadWorkspaceDestination };
    }) => Promise<AtomCommandResult<undefined, Error>>
  >(),
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: () => fixture.projects,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useConnectedEnvironmentIds: () => useAtomValue(connectedEnvironmentsAtom),
}));
vi.mock(import("../../state/presentation"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentPresentation: () => ({
    isReady: true,
    presentation: useAtomValue(configuredEnvironmentAtom) as never,
  }),
}));
vi.mock(import("../../hooks/useSidebarProjectGroups"), () => ({
  useSidebarProjectGroups: () => fixture.groups,
}));
vi.mock(import("../../state/threads"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      quietThreadShellAtom: ({ threadId }) => {
        const source = fixture.shellAtom;
        return Atom.make((get) => (source ? (get(source).get(threadId) ?? null) : null));
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => fixture.move) as never,
}));

const environmentId = EnvironmentId.make("local-workspace-test");
const connectedEnvironmentsAtom = Atom.make<readonly EnvironmentId[]>([]).pipe(Atom.keepAlive);
const configuredEnvironmentAtom = Atom.make<object | null>(null).pipe(Atom.keepAlive);
const sourceId = ProjectId.make("source");
const destinationId = ProjectId.make("destination");
const scratchId = ProjectId.make("scratch");
const timestamp = "2026-01-02T00:00:00.000Z";
const migrationError =
  "The thread moved, but its scheduled tasks could not be updated. Retry the move.";

function setup(threads: readonly EnvironmentThreadShell[]) {
  const { projectExpandedById } = useUiStateStore.getState();
  fixture.projects = [
    { id: sourceId, title: "Canopy", workspaceRoot: "/code/canopy" },
    { id: destinationId, title: "Canopy", workspaceRoot: "/checkouts/canopy" },
    { id: scratchId, title: "Scratch", workspaceRoot: "/scratch", isScratch: true as const },
  ].map((project) => ({
    ...project,
    environmentId,
    defaultModelSelection: null,
    scripts: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  }));
  fixture.groups = buildSidebarProjectSnapshots({
    projects: fixture.projects,
    settings: { sidebarProjectGroupingMode: "separate", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: environmentId,
    resolveEnvironmentLabel: () => null,
  });
  appAtomRegistry.set(connectedEnvironmentsAtom, [environmentId]);
  appAtomRegistry.set(configuredEnvironmentAtom, {});
  const shells = Atom.make<ReadonlyMap<ThreadId, EnvironmentThreadShell>>(
    new Map(threads.map((thread) => [thread.id, thread])),
  ).pipe(Atom.keepAlive);
  fixture.shellAtom = shells;
  fixture.move.mockReset();
  appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  return {
    refs: threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
    destinationFolderKey: fixture.groups.find((group) => group.id === destinationId)!.projectKey,
    moved(thread: EnvironmentThreadShell) {
      appAtomRegistry.set(
        shells,
        new Map(appAtomRegistry.get(shells)).set(thread.id, {
          ...thread,
          projectId: destinationId,
          worktreePath: null,
        }),
      );
    },
    remove(threadId: ThreadId) {
      const current = new Map(appAtomRegistry.get(shells));
      current.delete(threadId);
      appAtomRegistry.set(shells, current);
    },
    [Symbol.dispose]() {
      useUiStateStore.setState({ projectExpandedById });
      for (const thread of threads) {
        clearFailedThreadWorkspaceMove(scopeThreadRef(thread.environmentId, thread.id));
      }
      appAtomRegistry.set(threadWorkspaceDialogAtom, null);
      appAtomRegistry.set(connectedEnvironmentsAtom, []);
      appAtomRegistry.set(configuredEnvironmentAtom, null);
      useThreadSelectionStore.getState().clearSelection();
      fixture.shellAtom = undefined;
      fixture.groups = [];
    },
  };
}

const dialog = () => (
  <AppAtomRegistryProvider>
    <ThreadWorkspaceDialogHost />
  </AppAtomRegistryProvider>
);

it("finds duplicate project names by path and returns a worktree to its project root with the keyboard", async () => {
  const thread = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    worktreePath: "/worktrees/feature",
  });
  using data = setup([thread]);
  fixture.move.mockResolvedValue(AsyncResult.success(undefined));
  await using _screen = await render(dialog());
  await act(() => openThreadWorkspaceDialog(data.refs[0]!, "project"));
  const search = page.getByRole("combobox", { name: "Search projects" });
  await expect.element(search).toHaveFocus();
  const root = page.getByRole("option", { name: /Project root/ });
  await expect.element(root.getByText("/code/canopy", { exact: true })).toBeVisible();
  await search.fill("/checkouts/");
  await expect.element(root).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option").getByText("/checkouts/canopy", { exact: true }))
    .toBeVisible();
  await search.fill("unmatched");
  await expect.element(page.getByText("No projects match your search.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(fixture.move).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Clear search", exact: true }).last().click();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
  await expect.element(root).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { threadId: thread.id, target: { type: "project", projectId: sourceId } },
  });
});

it("offers only the allowed checkouts", async () => {
  const thread = makeThreadFixture({ environmentId, projectId: sourceId });
  using data = setup([thread]);
  fixture.move.mockResolvedValue(AsyncResult.success(undefined));
  await using _screen = await render(dialog());
  await act(() => openBulkThreadWorkspaceDialog(data.refs, { candidateProjectIds: [sourceId] }));
  await expect.element(page.getByText("No other projects in this environment.")).toBeVisible();
  await act(() =>
    openBulkThreadWorkspaceDialog(data.refs, { candidateProjectIds: [destinationId] }),
  );
  await expect.element(page.getByRole("option")).toHaveAttribute("aria-selected", "false");
  await expect.element(page.getByRole("combobox")).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { threadId: thread.id, target: { type: "project", projectId: destinationId } },
  });
});

it.each(["environment removal", "last thread disappears"] as const)(
  "keeps a bulk request through route changes until %s",
  async (end) => {
    const first = makeThreadFixture({
      environmentId,
      projectId: sourceId,
      id: ThreadId.make("one"),
    });
    const second = makeThreadFixture({
      environmentId,
      projectId: sourceId,
      id: ThreadId.make("two"),
    });
    using data = setup([first, second]);
    await using _screen = await render(dialog());
    const stale = await act(() => {
      openThreadWorkspaceDialog(data.refs[0]!, "project");
      const request = appAtomRegistry.get(threadWorkspaceDialogAtom)!;
      openBulkThreadWorkspaceDialog(data.refs);
      return request;
    });
    await act(() => {
      openBulkThreadWorkspaceDialog([]);
      openBulkThreadWorkspaceDialog([
        data.refs[0]!,
        scopeThreadRef(EnvironmentId.make("different-environment"), second.id),
      ]);
      closeThreadWorkspaceDialog(stale);
      retainThreadOverlaysForThread(null);
    });
    await expect
      .element(page.getByRole("dialog", { name: "Move 2 threads to project" }))
      .toBeVisible();
    await act(() => appAtomRegistry.set(connectedEnvironmentsAtom, []));
    await expect.element(page.getByRole("dialog")).toBeVisible();
    if (end === "environment removal") {
      await act(() => appAtomRegistry.set(configuredEnvironmentAtom, null));
    } else {
      await act(() => appAtomRegistry.set(connectedEnvironmentsAtom, [environmentId]));
      await act(() => data.remove(first.id));
      await expect.element(page.getByRole("dialog")).toBeVisible();
      await act(() => data.remove(second.id));
    }
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  },
);

it("keeps a failed destination selected after the shell moves and retries it on Enter", async () => {
  const thread = makeThreadFixture({ environmentId, projectId: sourceId });
  using data = setup([thread]);
  fixture.move
    .mockImplementationOnce(async () => {
      data.moved(thread);
      return AsyncResult.failure(Cause.fail(new Error(migrationError)));
    })
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  await using _screen = await render(dialog());
  await act(() => openThreadWorkspaceDialog(data.refs[0]!, "project"));
  await page.getByRole("option", { name: /checkouts\/canopy/ }).dblClick();
  await expect.element(page.getByRole("alert")).toHaveTextContent(migrationError);
  await expect
    .element(page.getByRole("option", { name: /Retry/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  const search = page.getByRole("combobox");
  await search.fill("unmatched");
  await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(fixture.move).toHaveBeenCalledTimes(1);
  await search.fill("");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move).toHaveBeenCalledTimes(2);
});

it("reopens a partially moved thread at its failed destination and clears the retry after success", async () => {
  const thread = makeThreadFixture({ environmentId, projectId: sourceId });
  using data = setup([thread]);
  const ref = scopeThreadRef(environmentId, thread.id);
  fixture.move
    .mockImplementationOnce(async () => {
      data.moved(thread);
      return AsyncResult.failure(Cause.fail(new Error(migrationError)));
    })
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  await using _screen = await render(dialog());
  await act(() => openThreadWorkspaceDialog(ref, "project"));
  await page.getByRole("option", { name: /checkouts\/canopy/ }).dblClick();
  await expect.element(page.getByRole("alert")).toHaveTextContent(migrationError);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await act(() => openThreadWorkspaceDialog(ref, "project"));
  await expect
    .element(page.getByRole("option", { name: /Retry.*checkouts\/canopy/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("alert")).toHaveTextContent(migrationError);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move).toHaveBeenCalledTimes(2);
  expect(fixture.move).toHaveBeenLastCalledWith({
    environmentId,
    input: { threadId: thread.id, target: { type: "project", projectId: destinationId } },
  });
  expect(readFailedThreadWorkspaceMove(ref)).toBeUndefined();
});

it("shows scratch paths without claiming they are Git worktrees", async () => {
  const thread = makeThreadFixture({
    environmentId,
    projectId: scratchId,
    worktreePath: "/scratch/thread",
    branch: null,
  });
  const second = makeThreadFixture({
    environmentId,
    id: ThreadId.make("two"),
    projectId: sourceId,
  });
  using data = setup([thread, second]);
  await using _screen = await render(dialog());
  await act(() => openThreadWorkspaceDialog(data.refs[0]!, "project"));
  await expect.element(page.getByText("/scratch/thread", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Worktree", { exact: true })).not.toBeInTheDocument();
  await act(() => openBulkThreadWorkspaceDialog(data.refs));
  await expect
    .element(page.getByRole("dialog", { name: "Move 2 threads to project" }))
    .toBeVisible();
  await expect.element(page.getByText(/Worktree threads will move/)).not.toBeInTheDocument();
});

it.each([1, 2])(
  "moves only the %i remaining threads after a partial bulk failure",
  async (failedCount) => {
    const first = makeThreadFixture({
      environmentId,
      projectId: sourceId,
      id: ThreadId.make("one"),
      title: "First change",
    });
    const failed = Array.from({ length: failedCount }, (_, index) =>
      makeThreadFixture({
        environmentId,
        projectId: sourceId,
        id: ThreadId.make(`failed-${index}`),
        title: `Failed change ${index}`,
      }),
    );
    using data = setup([first, ...failed]);
    const { destinationFolderKey } = data;
    useUiStateStore.getState().setProjectExpanded(destinationFolderKey, false);
    const selection = useThreadSelectionStore.getState();
    const keys = data.refs.map(scopedThreadKey);
    const unrelated = scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make("unrelated")));
    for (const key of keys) selection.toggleThread(key);
    const firstMove = Promise.withResolvers<AtomCommandResult<undefined, Error>>();
    fixture.move.mockReturnValueOnce(firstMove.promise);
    for (const thread of failed) {
      fixture.move.mockImplementationOnce(async () => {
        data.moved(thread);
        return AsyncResult.failure(Cause.fail(new Error(migrationError)));
      });
    }
    fixture.move.mockResolvedValue(AsyncResult.success(undefined));
    await using _screen = await render(dialog());
    await act(() => openBulkThreadWorkspaceDialog(data.refs));
    await page.getByRole("option", { name: /checkouts\/canopy/ }).dblClick();
    const total = failedCount + 1;
    await expect.element(page.getByRole("status")).toHaveTextContent(`Moving 0 of ${total}…`);
    expect(fixture.move).toHaveBeenCalledTimes(1);
    await act(() => selection.toggleThread(unrelated));
    await act(() => {
      data.moved(first);
      firstMove.resolve(AsyncResult.success(undefined));
    });
    const alert = page.getByRole("alert");
    await expect.element(alert.getByText(`Moved 1 of ${total} threads`)).toBeVisible();
    expect(useUiStateStore.getState().projectExpandedById[destinationFolderKey]).toBe(true);
    await expect
      .element(alert.getByRole("listitem").first())
      .toHaveTextContent(`Failed change 0: ${migrationError}`);
    const label =
      failedCount === 1 ? "Move remaining thread" : `Move ${failedCount} remaining threads`;
    const summary = failedCount === 1 ? "1 thread remaining" : `${failedCount} threads remaining`;
    await expect.element(page.getByRole("dialog", { name: `${label} to project` })).toBeVisible();
    await expect.element(page.getByText(summary, { exact: true })).toBeVisible();
    await expect
      .element(
        page.getByText(failed.map((thread) => thread.title).join(", "), { exact: true }).first(),
      )
      .toBeVisible();
    await expect.element(page.getByText("First change", { exact: true })).not.toBeInTheDocument();
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([...keys.slice(1), unrelated]),
    );
    await page.getByRole("option", { name: /code\/canopy/ }).click();
    const submit = page.getByRole("button", { name: label, exact: true });
    await expect.element(submit).toBeEnabled();
    if (failedCount === 1) {
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await act(() => openBulkThreadWorkspaceDialog(data.refs));
      await expect
        .element(page.getByRole("alert").getByRole("listitem"))
        .toHaveTextContent(`Failed change 0: ${migrationError}`);
      await expect
        .element(page.getByRole("option", { name: /Retry.*checkouts\/canopy/ }))
        .toHaveAttribute("aria-selected", "true");
      await act(() => {
        const shells = fixture.shellAtom!;
        appAtomRegistry.set(shells, new Map(appAtomRegistry.get(shells)).set(first.id, first));
      });
      await page.getByRole("button", { name: "Retry failed (1)" }).click();
    } else {
      await submit.click();
    }
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(fixture.move.mock.calls.slice(total).map(([call]) => call.input)).toEqual(
      failed.map((thread) => ({
        threadId: thread.id,
        target: { type: "project", projectId: failedCount === 1 ? destinationId : sourceId },
      })),
    );
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(new Set([unrelated]));
  },
);

it("keeps a busy failed thread in the dialog while retrying the idle one", async () => {
  const idle = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("idle"),
    title: "Idle change",
  });
  const busy = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("busy"),
    title: "Busy change",
  });
  using data = setup([idle, busy]);
  const keys = data.refs.map(scopedThreadKey);
  for (const key of keys) useThreadSelectionStore.getState().toggleThread(key);
  fixture.move
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(migrationError))))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(migrationError))))
    .mockResolvedValue(AsyncResult.success(undefined));

  await using _screen = await render(dialog());
  await act(() => openBulkThreadWorkspaceDialog(data.refs));
  await page.getByRole("option", { name: /checkouts\/canopy/ }).dblClick();
  const alert = page.getByRole("alert");
  await expect.element(alert.getByText("Busy change")).toBeVisible();
  await expect.element(alert.getByText("Idle change")).toBeVisible();

  await act(() => data.moved({ ...busy, hasPendingApprovals: true }));
  await page.getByRole("button", { name: /^Retry failed/ }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(alert.getByText("Moved 1 of 2 threads")).toBeVisible();
  await expect
    .element(alert.getByRole("listitem"))
    .toHaveTextContent(`Busy change: ${migrationError}`);
  expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(new Set([keys[1]]));
  expect(fixture.move.mock.calls.slice(2).map(([call]) => call.input.threadId)).toEqual([idle.id]);

  const retry = page.getByRole("button", { name: "Retry failed (1)" });
  await retry.click();
  await expect.element(alert.getByText("Busy change")).toBeVisible();
  expect(fixture.move).toHaveBeenCalledTimes(3);

  await act(() => data.moved(busy));
  await retry.click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move.mock.lastCall?.[0].input.threadId).toBe(busy.id);
  expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(new Set());
});

it("skips a thread already at the destination even if it becomes busy before a bulk move", async () => {
  const rooted = makeThreadFixture({
    environmentId,
    projectId: destinationId,
    id: ThreadId.make("already-rooted"),
    title: "Already at destination",
  });
  const moving = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("needs-move"),
    title: "Needs move",
  });
  using data = setup([rooted, moving]);
  fixture.move
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(migrationError))))
    .mockResolvedValue(AsyncResult.success(undefined));

  await using _screen = await render(dialog());
  await act(() => openBulkThreadWorkspaceDialog(data.refs));
  const destination = page.getByRole("option", { name: /checkouts\/canopy/ });
  await expect.element(destination).toBeVisible();
  await act(() => data.moved({ ...rooted, hasPendingApprovals: true }));
  await destination.dblClick();

  const alert = page.getByRole("alert");
  await expect.element(alert.getByText("Needs move")).toBeVisible();
  await expect.element(alert.getByText("Already at destination")).not.toBeInTheDocument();

  await act(() => data.moved(rooted));
  await page.getByRole("button", { name: "Retry failed (1)" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move.mock.calls.map(([call]) => call.input.threadId)).toEqual([
    moving.id,
    moving.id,
  ]);
});

it("clears a locally skipped thread on retry after another client moves it", async () => {
  const idle = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("idle"),
    title: "Idle change",
  });
  const busy = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("busy"),
    title: "Busy change",
    hasPendingApprovals: true,
  });
  using data = setup([idle, busy]);
  fixture.move.mockResolvedValue(AsyncResult.success(undefined));

  await using _screen = await render(dialog());
  await act(() => openBulkThreadWorkspaceDialog(data.refs));
  await page.getByRole("option", { name: /checkouts\/canopy/ }).dblClick();

  const alert = page.getByRole("alert");
  await expect
    .element(alert.getByRole("listitem"))
    .toHaveTextContent("Busy change: Finish or stop the thread's current work before moving it.");
  await act(() => data.moved(busy));
  await page.getByRole("button", { name: "Retry failed (1)" }).click();

  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move.mock.calls.map(([call]) => call.input.threadId)).toEqual([idle.id]);
});

it("preserves newly selected threads in a fresh bulk move after one thread failed earlier", async () => {
  const otherId = ProjectId.make("other");
  const failed = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("failed-a"),
    title: "Failed A",
  });
  const fresh = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("fresh-b"),
    title: "Fresh B",
  });
  using data = setup([failed, fresh]);
  fixture.projects = [
    ...fixture.projects,
    {
      id: otherId,
      title: "Other",
      workspaceRoot: "/code/other",
      environmentId,
      defaultModelSelection: null,
      scripts: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ];
  fixture.move
    .mockImplementationOnce(async () => {
      data.moved({ ...failed, projectId: destinationId });
      return AsyncResult.failure(Cause.fail(new Error(migrationError)));
    })
    .mockResolvedValue(AsyncResult.success(undefined));

  await using _screen = await render(dialog());
  await act(() => openThreadWorkspaceDialog(data.refs[0]!, "project"));
  await page.getByRole("option", { name: /checkouts\/canopy/ }).dblClick();
  await expect.element(page.getByRole("alert")).toHaveTextContent(migrationError);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await act(() => openBulkThreadWorkspaceDialog(data.refs));
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await page.getByRole("option", { name: /code\/other/ }).dblClick();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(fixture.move.mock.calls.slice(1).map(([call]) => call.input)).toEqual([
    { threadId: failed.id, target: { type: "project", projectId: otherId } },
    { threadId: fresh.id, target: { type: "project", projectId: otherId } },
  ]);
});

it("omits out-of-scope retained targets in a checkout-constrained picker while keeping them for unrestricted moves", async () => {
  const otherId = ProjectId.make("other-x");
  const thread = makeThreadFixture({
    environmentId,
    projectId: sourceId,
    id: ThreadId.make("checkout-retry"),
    title: "Checkout thread",
  });
  using data = setup([thread]);
  fixture.projects = [
    ...fixture.projects,
    {
      id: otherId,
      title: "Outside",
      workspaceRoot: "/code/outside",
      environmentId,
      defaultModelSelection: null,
      scripts: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ];
  fixture.move.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(migrationError))));

  await using _screen = await render(dialog());
  await act(() => openThreadWorkspaceDialog(data.refs[0]!, "project"));
  await page.getByRole("option", { name: /code\/outside/ }).dblClick();
  await expect.element(page.getByRole("alert")).toHaveTextContent(migrationError);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await act(() =>
    openBulkThreadWorkspaceDialog([data.refs[0]!], {
      candidateProjectIds: [sourceId, destinationId],
    }),
  );
  await expect.element(page.getByRole("option", { name: /code\/outside/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: /No project/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  expect(fixture.move).toHaveBeenCalledTimes(1);
  expect(readFailedThreadWorkspaceMove(data.refs[0]!)).toEqual({
    target: otherId,
    error: migrationError,
  });
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await act(() => openThreadWorkspaceDialog(data.refs[0]!, "project"));
  await expect
    .element(page.getByRole("option", { name: /Retry.*code\/outside/ }))
    .toHaveAttribute("aria-selected", "true");
});
