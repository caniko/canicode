import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthEnvironmentScope,
  type EditorId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../test/render";
import { useRightPanelStore } from "../rightPanelStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "../state/primaryEnvironment";

const state = vi.hoisted(() => ({
  allowed: true,
  forwardable: true,
  listeners: new Set<() => void>(),
  openEditor: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  search: vi.fn(),
  choose: vi.fn(),
  openFile: vi.fn(),
  openExternal: vi.fn(),
  copy: vi.fn(),
  download: vi.fn(),
  pullRequests: [] as ThreadPullRequestLink[],
}));

vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => state.search) as never,
}));
vi.mock(import("../state/use-atom-command"), async (original) => {
  const { threadEnvironment } = await import("../state/threads");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === threadEnvironment.linkPullRequest
        ? state.link
        : command === threadEnvironment.unlinkPullRequest
          ? state.unlink
          : state.openEditor) as never,
  };
});
vi.mock(import("../state/session"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    id !== null &&
    (scope !== AuthOrchestrationOperateScope || id !== threadRef.environmentId || state.allowed);
  return {
    ...(await original()),
    readEnvironmentScope,
    readPreparedConnection: (() => ({ httpBaseUrl: location.origin })) as never,
    useEnvironmentScope: (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(id, scope),
      ),
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => serverConfig);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
    environmentServerConfigsAtom: Atom.make(
      () => new Map([[threadRef.environmentId, serverConfig]]),
    ) as never,
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: (() => ({ pullRequests: state.pullRequests })) as never,
  useProjects: (() => [{ id: projectId, environmentId: threadRef.environmentId }]) as never,
}));
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("../hooks/useLocalStorage"), async (original) => ({
  ...(await original()),
  useLocalStorage: (() => ["vscode", vi.fn()]) as never,
  getLocalStorageItem: (() => "vscode") as never,
}));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () =>
    ({
      contextMenu: { show: state.choose },
      shell: { openExternal: state.openExternal },
    }) as never,
}));
vi.mock(import("../hooks/useFileMetadata"), async (original) => ({
  ...(await original()),
  useFileMetadata: ((_id: unknown, path: string) =>
    path.includes("user.ts")
      ? null
      : { kind: path.includes("src") ? "directory" : "file" }) as never,
}));
vi.mock(import("./files/useFileDownload"), () => ({ useFileDownload: () => state.download }));
vi.mock(import("../env"), async (original) => ({ ...(await original()), isElectron: true }));
// Unless identified by the desktop, this environment runs on another machine.
vi.mock(import("../state/portForwards"), async (original) => ({
  ...(await original()),
  canForwardPorts: () => state.forwardable,
  useForwardLocality: (id) => (id === null ? "unknown" : "remote"),
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  })) as never,
}));
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
    serverConfig: null,
  })) as never,
}));
vi.mock(import("@t3tools/client-runtime/change-request-links"), async (original) => ({
  ...(await original()),
  resolvePullRequestPreviewTarget: () => null,
  findProjectForChangeRequest: ((projects: readonly { id: ProjectId }[]) => projects[0]) as never,
}));

import ChatMarkdown from "./ChatMarkdown";

const threadRef = {
  environmentId: EnvironmentId.make("selected"),
  threadId: ThreadId.make("thread"),
};
const projectId = ProjectId.make("project");
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "example/repo",
  number: 42,
  url: "https://github.com/example/repo/pull/42",
  source: "manual",
  linkedAt: "2026-09-08T00:00:00.000Z",
  snapshot: null,
  stack: null,
};
const serverConfig = {
  availableEditors: ["vscode", "file-manager"] as readonly EditorId[],
  shellRevealInFileManager: true,
  shellRevealInFileManagerKind: "xdg-open",
  environment: { platform: { os: "linux" }, capabilities: {} },
};

function setup() {
  using stack = new DisposableStack();
  state.allowed = true;
  state.forwardable = true;
  state.listeners.clear();
  state.pullRequests = [];
  state.openEditor.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.link.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.unlink.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.search.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  state.choose.mockReset().mockResolvedValue(null);
  state.openFile.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
  state.copy.mockReset().mockResolvedValue(undefined);
  state.download.mockReset();
  const { openFile } = useRightPanelStore.getState();
  useRightPanelStore.setState({ openFile: state.openFile });
  stack.defer(() => useRightPanelStore.setState({ openFile }));
  stack.use(vi.spyOn(navigator.clipboard, "writeText").mockImplementation(state.copy));
  stack.use(
    vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      const item = items[0]!;
      await state.copy(await (await item.getType("text/plain")).text());
    }),
  );
  return stack.move();
}

async function renderMarkdown(text: string) {
  const screen = await render(
    <AppAtomRegistryProvider>
      <ChatMarkdown cwd="/work" threadRef={threadRef} text={text} />
    </AppAtomRegistryProvider>,
  );
  const anchor = () => screen.container.querySelector("a")!;
  return Object.assign(screen, {
    anchor,
    openContextMenu: () =>
      act(async () => {
        anchor().dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      }),
  });
}

function offeredActions() {
  return state.choose.mock.lastCall![0].map((item: { id: string }) => item.id);
}

async function setAllowed(allowed: boolean) {
  await act(async () => {
    state.allowed = allowed;
    for (const listener of state.listeners) listener();
  });
}

function setupLinuxDesktop() {
  const stack = setup();
  stack.use(
    stubGlobal("desktopBridge", {
      getClientPlatform: () => "linux",
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
      getClientSettings: async () => ({}),
    }),
  );
  const previous = appAtomRegistry.get(hostEnvironmentIdAtom);
  stack.defer(() => appAtomRegistry.set(hostEnvironmentIdAtom, previous));
  appAtomRegistry.set(hostEnvironmentIdAtom, threadRef.environmentId);
  return stack;
}

it.each([
  ["movie.mp4", "/work/movie.mp4"],
  ["file:///work/two%20words.txt", "/work/two words.txt"],
])("opens %s with the Linux default app without starting a preview", async (href, cwd) => {
  using _setup = setupLinuxDesktop();
  await using screen = await renderMarkdown(`[File](${href})`);
  await userEvent.click(screen.anchor());
  await vi.waitFor(() =>
    expect(state.openEditor).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: { cwd, editor: "file-manager", position: {} },
    }),
  );
  expect(state.openFile).not.toHaveBeenCalled();
  expect(screen.container.querySelector("video")).toBeNull();
});

it("previews workspace and external images inside the Linux desktop app", async () => {
  using _setup = setupLinuxDesktop();
  await using screen = await renderMarkdown(
    "[Logo](assets/logo.webp) [Screenshot](file:///tmp/my%20shot.PNG)",
  );
  const [logo, screenshot] = screen.container.querySelectorAll("a");
  await userEvent.click(logo!);
  await vi.waitFor(() =>
    expect(state.openFile).toHaveBeenCalledWith(threadRef, "assets/logo.webp", undefined),
  );

  const src = document.createElement("canvas").toDataURL();
  state.search.mockResolvedValue(AsyncResult.success({ relativeUrl: src }));
  await userEvent.click(screenshot!);
  const image = page.getByRole("img", { name: "my shot.PNG" });
  await expect.element(image).toHaveAttribute("src", src);
  expect(state.openEditor).not.toHaveBeenCalled();
  expect(state.openExternal).not.toHaveBeenCalled();
});

it("keeps line numbers for Ctrl-click and the file viewer, not for XDG", async () => {
  using _setup = setupLinuxDesktop();
  await using screen = await renderMarkdown("[Readme](docs/readme.md#L7)");
  await userEvent.click(screen.anchor());
  await userEvent.click(screen.anchor(), { modifiers: ["Control"] });
  await vi.waitFor(() => expect(state.openEditor).toHaveBeenCalledTimes(2));
  expect(state.openEditor.mock.calls.map(([request]) => request.input)).toEqual([
    { editor: "file-manager", cwd: "/work/docs/readme.md", position: {} },
    { editor: "vscode", cwd: "/work/docs/readme.md:7", projectRoot: "/work" },
  ]);
  state.choose.mockResolvedValue("open-file");
  await screen.openContextMenu();
  expect(offeredActions()).toContain("open-file");
  expect(state.openFile).toHaveBeenCalledWith(threadRef, "docs/readme.md", 7);
  await setAllowed(false);
  await userEvent.click(screen.anchor());
  expect(state.openFile).toHaveBeenCalledTimes(2);
  expect(state.openEditor).toHaveBeenCalledTimes(2);
});

it.each(["click", "auxclick"])("hands desktop %s to the system browser once", async (event) => {
  using _setup = setup();
  const url = "https://example.org/a?x=1&b=2#top";
  await using screen = await renderMarkdown(`[Site](${url})`);
  const click = new MouseEvent(event, {
    bubbles: true,
    cancelable: true,
    button: event === "click" ? 0 : 1,
  });
  await act(async () => {
    screen.anchor().dispatchEvent(click);
  });
  expect(click.defaultPrevented).toBe(true);
  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(url);
});

it("opens the managed desktop's localhost link even without port forwarding", async () => {
  using _setup = setupLinuxDesktop();
  state.forwardable = false;
  const url = "http://localhost:3000/docs?x=1#top";
  await using screen = await renderMarkdown(`[App](${url})`);
  await userEvent.click(screen.anchor());
  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(url);
});

it("removes host actions after revocation while keeping file preview and copying", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Readme](docs/readme.md)");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["open", "reveal", "download", "copy-relative", "copy-full"]);
  await setAllowed(false);
  state.choose.mockResolvedValue("download");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["download", "copy-relative", "copy-full"]);
  expect(state.download).toHaveBeenCalledWith("/work", expect.any(Promise));
  await expect(state.download.mock.lastCall![1]).resolves.toBe("/work/docs/readme.md");
  state.choose.mockResolvedValue("copy-full");
  await screen.openContextMenu();
  await vi.waitFor(() => expect(state.copy).toHaveBeenCalledWith("/work/docs/readme.md"));
  await act(async () => screen.anchor().click());
  expect(state.openFile).toHaveBeenCalledWith(threadRef, "docs/readme.md", undefined);
  expect(state.openEditor).not.toHaveBeenCalled();
});

it.each(["link-to-thread"])("rechecks %s after a native context menu returns", async (action) => {
  using _setup = setup();
  state.pullRequests = action === "unlink-from-thread" ? [linkedPullRequest] : [];
  const command = action === "link-to-thread" ? state.link : state.unlink;
  let choose: (action: string) => void = () => {
    throw new Error("Menu not opened");
  };
  state.choose.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        choose = resolve;
      }),
  );
  await using screen = await renderMarkdown(`[Review](${linkedPullRequest.url})`);
  await screen.openContextMenu();
  expect(offeredActions()).toContain(action);
  await act(async () => {
    state.allowed = false;
    choose(action);
  });
  expect(command).not.toHaveBeenCalled();

  await setAllowed(true);
  state.choose.mockResolvedValue(action);
  await screen.openContextMenu();
  await vi.waitFor(() =>
    expect(command).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: expect.objectContaining({
        threadId: threadRef.threadId,
        repository: "example/repo",
        number: 42,
      }),
    }),
  );
});

it("opens a remote environment's localhost link in the system browser through a forward", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[App](http://localhost:3000/docs?x=1#top)");
  // Keeps the test page from following the link; React's handlers run before this.
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(screen.anchor(), { modifiers: ["ControlOrMeta"] });
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs?x=1#top"),
  );
  expect(state.openExternal).not.toHaveBeenCalledWith("http://localhost:3000/docs?x=1#top");
});
