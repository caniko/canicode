import "~/index.css";
import {
  BANKED_RESET_ISSUER,
  EnvironmentId,
  ThreadId,
  type OperatorRequestRecord,
} from "@t3tools/contracts";
import { page } from "vite-plus/test/browser";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../test/render";
import type { PendingOperatorRequest } from "~/state/operatorRequests";
import type * as SessionState from "~/state/session";
import { OperatorRequestsInbox } from "./OperatorRequestsInbox";

const mocks = vi.hoisted(() => ({
  answer: vi.fn(),
  cancel: vi.fn(),
  getPreviewUrl: vi.fn(),
  refresh: vi.fn(),
  entries: [] as PendingOperatorRequest[],
}));
const primary = EnvironmentId.make("primary");
const remote = EnvironmentId.make("remote");
const threadId = ThreadId.make("request-thread");
const createdAt = "2026-11-27T08:00:00Z";
const vagrant = {
  requestId: "review-vm",
  title: "Review VM",
  reason: "VM needs a decision.",
  kind: "vagrant",
  privilege: "user",
  status: "pending",
  threadId,
  createdAt,
  updatedAt: createdAt,
  waitPolicy: { mode: "async" },
  surfaces: { inlineForm: { quickActions: [{ id: "approve", label: "Approve VM" }] } },
} satisfies OperatorRequestRecord;
const agenix = {
  requestId: "unlock",
  title: "Unlock key",
  kind: "agenix",
  privilege: "fido2-user",
  status: "active",
  createdAt,
  updatedAt: createdAt,
  waitPolicy: { mode: "async" },
} satisfies OperatorRequestRecord;

vi.mock("~/state/operatorRequests", async () => {
  const { Atom } = await import("effect/reactivity");
  const permissionAtom = () => Atom.make(true);
  return {
    operatorRequestEnvironment: {
      answer: { label: "answer", permissionAtom },
      launchDesktop: { label: "launch", permissionAtom },
      cancel: { label: "cancel", permissionAtom },
      getPreviewUrl: { label: "getPreviewUrl", permissionAtom },
    },
    usePendingOperatorRequests: () => ({
      entries: mocks.entries,
      isPending: false,
      hasError: false,
      refresh: mocks.refresh,
    }),
  };
});
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: ({ label }: { label: "answer" | "cancel" | "getPreviewUrl" }) => mocks[label],
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionState>()),
  readPreparedConnection: (id: EnvironmentId) =>
    id === remote
      ? {
          target: { _tag: "BearerConnectionTarget", connectionId: "local:backend" },
          httpBaseUrl: "http://127.0.0.1:3973",
        }
      : undefined,
}));

function setup() {
  vi.clearAllMocks();
  mocks.entries = [
    { request: vagrant, environmentId: primary },
    { request: agenix, environmentId: remote },
  ];
  mocks.answer.mockResolvedValue(AsyncResult.success({ ...vagrant, status: "submitted" }));
  mocks.cancel.mockResolvedValue(AsyncResult.success({ ...agenix, status: "cancelled" }));
}

it("counts connected environments' requests, filters by kind, and links only linked requests", async () => {
  setup();
  await using screen = await render(<OperatorRequestsInbox />);
  await expect.element(screen.getByText("2 pending", { exact: true })).toBeInTheDocument();
  await expect.element(screen.getByText("VM needs a decision.")).toBeInTheDocument();
  await expect
    .element(screen.getByRole("link", { name: "Open thread" }))
    .toHaveAttribute("href", "/primary/request-thread");
  await screen.getByRole("button", { name: "Agenix 1" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Agenix 1" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByText("Unlock key")).toBeInTheDocument();
  await expect.element(screen.getByText("Review VM")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("link", { name: "Open thread" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Ops 0" }).click();
  await expect.element(screen.getByText("No pending Ops requests.")).toBeInTheDocument();
});

it.each([
  { width: 390, choice: "Not now", actionId: "not-now", status: "declined" },
  { width: 1440, choice: "Use one reset", actionId: "use-one", status: "submitted" },
])(
  "offers a single threadless reset decision at $width px",
  async ({ width, choice, actionId, status }) => {
    setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 844);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    mocks.entries = [
      {
        environmentId: primary,
        request: {
          requestId: "reset",
          issuerNamespace: BANKED_RESET_ISSUER,
          title: "Use one banked Codex reset?",
          reason:
            "The weekly limit blocks this account for about 2 h. Banked resets: 2. Your choice applies to all chats using this account for this limit.",
          kind: "custom",
          privilege: "user",
          status: "pending",
          createdAt,
          updatedAt: createdAt,
          waitPolicy: { mode: "sync", onTimeout: "cancel" },
          surfaces: {
            inlineForm: {
              quickActions: [
                { id: "use-one", label: "Use one reset", style: "primary" },
                { id: "not-now", label: "Not now" },
              ],
            },
          },
        },
      },
    ];
    await using screen = await render(<OperatorRequestsInbox />);
    await expect.element(screen.getByText("1 pending", { exact: true })).toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: "Open thread" })).not.toBeInTheDocument();
    expect(Array.from(document.querySelectorAll("article button"), (b) => b.textContent)).toEqual([
      "Use one reset",
      "Not now",
    ]);
    await screen.getByRole("button", { name: choice }).click();
    expect(mocks.answer).toHaveBeenCalledWith({
      environmentId: primary,
      input: { requestId: "reset", status, actionId, decidedVia: "inline" },
    });
  },
);

it("routes inline resolution and cancellation to each request's own environment", async () => {
  setup();
  await using screen = await render(<OperatorRequestsInbox />);
  await screen.getByRole("button", { name: "Approve VM" }).click();
  await expect.element(screen.getByText("Submitted", { exact: true })).toBeInTheDocument();
  expect(mocks.answer).toHaveBeenCalledWith({
    environmentId: primary,
    input: {
      requestId: vagrant.requestId,
      threadId,
      status: "submitted",
      decidedVia: "inline",
      actionId: "approve",
    },
  });
  await screen.getByRole("button", { name: "Cancel request" }).click();
  await expect.element(screen.getByText("Cancelled", { exact: true })).toBeInTheDocument();
  expect(mocks.cancel).toHaveBeenCalledWith({
    environmentId: remote,
    input: { requestId: agenix.requestId },
  });
});

it("opens a threadless request in the desktop system browser using its own environment", async () => {
  setup();
  const openExternal = vi.fn().mockResolvedValue(true);
  using _desktop = stubGlobal("desktopBridge", {
    getHostEnvironmentId: async () => remote,
    openExternal,
  });
  using open = vi.spyOn(window, "open").mockReturnValue(null);
  const url = "http://127.0.0.1:4321/review?token=test";
  mocks.getPreviewUrl.mockResolvedValue(AsyncResult.success(url));
  mocks.entries = [
    { environmentId: remote, request: { ...agenix, surfaces: { previewAvailable: true } } },
  ];
  await using screen = await render(<OperatorRequestsInbox />);
  await screen.getByRole("button", { name: "Prepare interactive preview" }).click();
  const launch = screen.getByRole("button", { name: "Open preview in browser" });
  await expect.element(launch).toBeEnabled();
  await launch.click();
  expect(mocks.getPreviewUrl).toHaveBeenCalledExactlyOnceWith({
    environmentId: remote,
    input: { requestId: agenix.requestId },
  });
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
  expect(open).not.toHaveBeenCalled();
});
