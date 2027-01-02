import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ThreadId,
  type ContextMenuItem,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  effects: [] as string[],
  archivedAt: null as string | null,
  pinnedAt: null as string | null,
  latestRun: null as { readonly status: string; readonly completedAt: string | null } | null,
  completed: deferred<void>(),
  undoNotice: vi.fn<(notice: { undo: () => Promise<unknown> }) => void>(),
  show: vi.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
      position: { x: number; y: number },
    ) => Promise<ThreadActionMenuId | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

vi.mock("../components/CustomSnoozeDialog", () => ({ requestCustomSnooze: vi.fn() }));
vi.mock("./useAcpNativeSessions", () => ({ readEnvironmentSupportsSessionResume: () => false }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => false }));
vi.mock("../state/workspaceEnvironment", () => ({
  reloadWorkspaceEnvironment: vi.fn(),
  useWorkspaceEnvironmentReviewPermission: () => false,
  useWorkspaceEnvironmentStatus: () => null,
  useWorkspaceTasks: () => ({ active: [] }),
  workspaceEnvironmentReloadPermissionAtom: () => null,
  workspaceEnvironmentTarget: () => null,
}));
vi.mock("../worktreeEnvrcApproval", () => ({ openWorktreeEnvrcApproval: vi.fn() }));
vi.mock("../components/resumeSessionDialogState", () => ({ openResumeSessionDialog: vi.fn() }));
vi.mock("../lib/copyThreadTranscript", () => ({ copyThreadTranscript: vi.fn() }));
vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useGT: () => vi.fn(),
  useMessages: () => vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({
    state: { matches: [], location: { href: "/" } },
    history: { subscribe: () => () => {} },
    navigate: async () => recordEffect("project-settings"),
  }),
}));
vi.mock("../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../lib/archivedThreadsState", () => ({ refreshArchivedThreadsForEnvironment: vi.fn() }));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => false }));
vi.mock("../lib/attachmentUploadQueue", () => ({}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/vcs", () => ({ vcsEnvironment: {} }));
vi.mock("../components/chat/useForceStopThread", () => ({ useForceStopThread: () => vi.fn() }));
vi.mock("../state/session", () => ({
  environmentSession: {},
  useEnvironmentScope: () => false,
  useEnvironmentScopeDenied: () => false,
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.granted.has(environmentId),
  readEnvironmentScopeDenied: (environmentId: string) => !state.granted.has(environmentId),
}));
vi.mock("../state/entities", () => ({
  useChildThreadInputs: () => [],
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readThreadShells: () => [],
  readThreadShell: () => ({
    id: "thread",
    environmentId: "secondary",
    projectId: "project",
    title: "Thread",
    branch: "main",
    worktreePath: null,
    archivedAt: state.archivedAt,
    pinnedAt: state.pinnedAt,
    handoff: null,
    lineage: { relationshipToParent: null },
    runtime: null,
    latestRun: state.latestRun,
  }),
  useProjects: () => [{ id: "project", environmentId: "secondary" }],
  useQuietThreadShell: () => null,
}));
vi.mock("../state/autopilot", () => ({
  openAutopilot: () => recordEffect("autopilot"),
  supportsAutopilot: () => true,
}));
vi.mock("../state/threadWorkspace", () => ({
  openThreadWorkspaceDialog: () => recordEffect("move-workspace"),
  readCanMoveThreadWorkspace: (environmentId: string) => state.granted.has(environmentId),
}));
vi.mock("../state/threadHandoff", () => ({
  openThreadHandoffDialog: () => {},
  readCanMoveThreads: () => false,
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "primary" }));
vi.mock("../state/threads", () => ({
  threadEnvironment: {
    updateMetadata: "metadata",
    unpin: "unpin",
    pin: "pin",
    archive: "archive",
    unarchive: "unarchive",
    delete: "delete",
  },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => async () => {
    recordEffect(command);
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.show, close: () => {} },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "project",
  derivePhysicalProjectKey: () => "project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../sidebarProjectGrouping", () => ({
  buildPhysicalToLogicalProjectKeyMap: () => new Map(),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadUnread: () => recordEffect("mark-unread"),
    }),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: () => state.completed.resolve() },
}));
vi.mock("./showThreadUndoNotice", () => ({ showThreadUndoNotice: state.undoNotice }));
vi.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  snoozeWakeDescription: () => "later",
}));
vi.mock("./useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: () => recordEffect("copy") }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => recordEffect("draft"),
}));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      confirmThreadDelete: true,
      timestampFormat: "12-hour",
    }),
}));
vi.mock("./useThreadActions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  canTurnThreadIntoProject: () => false,
}));

import { useThreadLifecycle } from "../components/chat/useThreadLifecycle";
import { readThreadShell } from "../state/entities";
import { useThreadActionMenu } from "./useThreadActionMenu";

const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const pinnedAt = "2026-01-02T00:00:00.000Z";

function renderHook<T>(useHook: () => T) {
  let result!: T;
  function Probe() {
    result = useHook();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return result;
}

function createMenu() {
  return renderHook(() =>
    useThreadActionMenu({
      threadRef: target,
      projectCwd: "/project",
      onStartRename: () => recordEffect("rename"),
      canShareWithGuest: false,
    }),
  );
}

beforeEach(() => {
  state.granted = new Set(["primary"]);
  state.effects = [];
  state.archivedAt = null;
  state.pinnedAt = null;
  state.latestRun = null;
  state.completed = deferred<void>();
  state.undoNotice.mockClear();
  state.show.mockReset().mockResolvedValue(null);
});

describe("thread menu actions", () => {
  it.each([
    ["unpin", "pin"],
    ["archive", "unarchive"],
  ] as const)("runs %s immediately and offers Undo", async (action, inverse) => {
    state.granted.add("secondary");
    if (action === "unpin") state.pinnedAt = pinnedAt;
    const menu = createMenu().readMenu()!;
    expect(menu.items.find(({ id }) => id === action)).toBeDefined();
    const result = menu.run(action);
    expect(state.effects).toEqual([action]);
    await result;
    expect(state.undoNotice).toHaveBeenCalledOnce();
    await state.undoNotice.mock.calls[0]![0].undo();
    expect(state.effects).toEqual([action, inverse]);
  });

  it("keeps the thread when delete confirmation is declined", async () => {
    state.granted.add("secondary");
    await createMenu().readMenu()!.run("delete");
    expect(state.effects).toEqual(["confirm"]);
  });

  it.each(["pin", "unpin"] as const)("thread.pin runs %s once per press", async (action) => {
    if (action === "unpin") state.pinnedAt = pinnedAt;
    const { shortcuts } = renderHook(() =>
      useThreadLifecycle({
        environmentId: target.environmentId,
        activeThreadRef: target,
        activeThreadId: target.threadId,
        activeThreadShell: readThreadShell(target),
        activeThreadKey: null,
        threadDetailRef: null,
        localCheckoutBranchMismatch: null,
        serverConfig: {},
      } as Parameters<typeof useThreadLifecycle>[0]),
    );
    vi.stubGlobal("document", { querySelector: () => null });
    vi.stubGlobal("Element", vi.fn());
    try {
      const toggle = shortcuts["thread.pin"];
      const press = (repeat: boolean) =>
        toggle({ event: { repeat } } as Parameters<typeof toggle>[0]);
      expect(press(false)).toBe(false);
      state.granted.add("secondary");
      press(true);
      expect(state.effects).toEqual([]);
      press(false);
      expect(state.effects).toEqual([action]);
    } finally {
      vi.unstubAllGlobals();
    }
    if (action === "unpin") {
      await vi.waitFor(() => expect(state.undoNotice).toHaveBeenCalledOnce());
    }
  });
});

describe("thread menu permissions", () => {
  it("offers a workspace move only while the thread is not archived", () => {
    state.granted.add("secondary");
    const menu = createMenu();
    const moveItem = () => menu.readMenu()?.items.find(({ id }) => id === "move-workspace");
    expect(moveItem()?.label).toBe("Move to project…");
    state.archivedAt = "2026-01-02T00:00:00.000Z";
    expect(moveItem()).toBeUndefined();
  });

  it.each(["unpin", "archive", "delete", "autopilot"] as const)(
    "%s rechecks after the native menu closes",
    async (action) => {
      state.granted.add("secondary");
      if (action === "unpin") state.pinnedAt = pinnedAt;
      const choice = deferred<ThreadActionMenuId | null>();
      state.show.mockReturnValue(choice.promise);
      createMenu().openMenu(position);
      state.granted.delete("secondary");
      choice.resolve(action);
      await state.completed.promise;
      expect(state.effects).toEqual([]);
      expect(state.undoNotice).not.toHaveBeenCalled();
    },
  );
});
