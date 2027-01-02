import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  type AnyRouter,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { ComponentProps, ContextType, ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { openCommandPalette } from "../../commandPaletteBus";
import { CommandPalette } from "../CommandPalette";
import Sidebar from "../Sidebar";
import { SidebarProvider } from "../ui/sidebar";
import { ProposedPlanCard } from "../chat/ProposedPlanCard";
import { AssistantTimelineRow } from "../chat/TimelineAssistantRows";
import { TimelineRowCtx } from "../chat/timelineRowContext";
import { consumePlanImport } from "./planImport";

const scope = { environmentId: EnvironmentId.make("remote"), projectId: ProjectId.make("app") };
const threadRef = { environmentId: scope.environmentId, threadId: ThreadId.make("thread") };
const folder = {
  environmentId: EnvironmentId.make("local"),
  id: ProjectId.make("other"),
  title: "Other project",
  workspaceRoot: "/workspace",
};
const newThread = vi.fn();
const showMenu = vi.fn(
  async (items: { id: string; label: string }[]) =>
    items.find((item) => item.label === "Execution plans…")?.id ?? null,
);

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: ((ref: typeof threadRef) =>
    ref.threadId === threadRef.threadId && ref.environmentId === threadRef.environmentId
      ? { ...scope, id: ref.threadId }
      : null) as never,
  useAssistantMessageText: () => null,
}));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useHandleNewThread: (() => ({
    activeThread: null,
    activeDraftThread: { ...scope, threadId: threadRef.threadId },
    defaultProjectRef: { environmentId: folder.environmentId, projectId: folder.id },
    handleNewThread: newThread,
  })) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useClientSettings: (select) =>
      actual.useClientSettings(
        select && ((settings) => select({ ...settings, boringSidebarEnabled: true })),
      ),
  };
});
vi.mock(import("~/hooks/useSidebarProjectGroups"), () => ({
  useSidebarProjectGroups: (() => [
    {
      ...folder,
      projectKey: "other",
      displayName: folder.title,
      pinned: true,
      archived: false,
      memberProjectRefs: [{ environmentId: folder.environmentId, projectId: folder.id }],
      memberProjects: [folder],
    },
  ]) as never,
}));
vi.mock(import("~/localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ contextMenu: { show: showMenu } })) as never,
}));

function previewRouter(content: ReactNode) {
  const root = createRootRoute();
  const home = createRoute({ getParentRoute: () => root, path: "/", component: () => content });
  const preview = createRoute({ getParentRoute: () => root, path: "/execution-plans" });
  return createRouter({
    routeTree: root.addChildren([home, preview]),
    history: createMemoryHistory({ initialEntries: ["/?prepared=stale"] }),
  });
}

async function expectImport(router: AnyRouter, source: string) {
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/execution-plans"));
  const { search, state } = router.history.location;
  const params = new URLSearchParams(search);
  const importToken = params.get("importToken");
  expect.assert(importToken);
  expect(Object.fromEntries(params)).toEqual({
    env: scope.environmentId,
    project: scope.projectId,
    importToken,
  });
  expect(decodeURIComponent(search)).not.toContain("private step");
  expect(JSON.stringify(state)).not.toContain("private step");
  expect(consumePlanImport(importToken, scope)?.source).toBe(source);
  expect(newThread).not.toHaveBeenCalled();
}

it("stages the full proposed plan while collapsed and keeps the existing actions", async () => {
  const source = [
    "# Plan",
    ...Array.from({ length: 25 }, (_, i) => `- Step ${i}`),
    "- private step",
  ].join("\r\n");
  const router = previewRouter(
    <ProposedPlanCard
      planMarkdown={source}
      environmentId={scope.environmentId}
      threadRef={threadRef}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );
  await using _screen = await render(<RouterProvider router={router} />);
  await expect.element(page.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(page.getByText("private step")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Plan actions" }).click();
  for (const name of ["Copy to clipboard", "Download as markdown", "Save to workspace"]) {
    await expect.element(page.getByRole("menuitem", { name })).toBeVisible();
  }
  await page.getByRole("menuitem", { name: "Preview execution plan" }).click();
  await expectImport(router, source);
});

it("previews only completed assistant plan Markdown", async () => {
  const source = [
    "# Plan",
    ...["A", "B", "C", "D", "E"].map((section) => `## Section ${section}\nprivate step`),
  ].join("\n\n");
  const context = {
    activeThreadEnvironmentId: scope.environmentId,
    threadRef,
    listRef: { current: null },
    citationRequest: null,
  } as ContextType<typeof TimelineRowCtx>;
  const router = previewRouter(
    <TimelineRowCtx value={context}>
      {[
        { id: "ordinary", text: "ordinary response", streaming: false },
        { id: "streaming", text: `${source}\nunfinished`, streaming: true },
        { id: "complete", text: source, streaming: false },
      ].map(({ id, text, streaming }) => (
        <AssistantTimelineRow
          key={id}
          row={
            {
              kind: "message",
              id,
              message: { id: MessageId.make(id), role: "assistant", text, streaming },
              showAssistantMeta: false,
            } as ComponentProps<typeof AssistantTimelineRow>["row"]
          }
        />
      ))}
    </TimelineRowCtx>,
  );
  await using _screen = await render(<RouterProvider router={router} />);
  const preview = page.getByRole("button", { name: "Open in Preview" });
  await expect.element(preview).toBeVisible();
  expect(preview.all()).toHaveLength(1);
  await preview.click();
  await expectImport(router, source);
});

it("opens execution plans for the active draft, not the default project", async () => {
  const router = previewRouter(<CommandPalette>{null}</CommandPalette>);
  await using _screen = await render(<RouterProvider router={router} />);
  openCommandPalette({ query: "Execution plans" });
  await page.getByRole("option", { name: /Execution plans…/ }).click();
  await vi.waitFor(() =>
    expect(router.history.location.href).toBe("/execution-plans?env=remote&project=app"),
  );
  expect(newThread).not.toHaveBeenCalled();
});

it("uses the clicked sidebar folder rather than the active draft", async () => {
  const router = previewRouter(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await using _screen = await render(<RouterProvider router={router} />);
  await page.getByText(folder.title).click({ button: "right" });
  await vi.waitFor(() =>
    expect(router.history.location.href).toBe("/execution-plans?env=local&project=other"),
  );
  expect(newThread).not.toHaveBeenCalled();
});
