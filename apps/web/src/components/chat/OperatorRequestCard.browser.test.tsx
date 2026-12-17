import { EnvironmentId, ThreadId, type OperatorRequestRecord } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { OperatorRequestCard } from "./OperatorRequestCard";

const mocks = vi.hoisted(() => ({
  answer: vi.fn(),
  launch: vi.fn(),
  getPreviewUrl: vi.fn(),
}));

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("thread");
const createdAt = "2026-11-27T08:00:00Z";
const request = {
  requestId: "operator-1",
  title: "Review change",
  kind: "vagrant",
  privilege: "user",
  threadId,
  status: "pending",
  waitPolicy: { mode: "async" },
  createdAt,
  updatedAt: createdAt,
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
  };
});
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: ({ label }: { label: "answer" | "launch" | "getPreviewUrl" }) => mocks[label],
}));
vi.mock("~/state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { primaryEnvironmentIdAtom: Atom.make(EnvironmentId.make("local")) };
});

function setup() {
  vi.clearAllMocks();
  mocks.answer.mockResolvedValue(AsyncResult.success({ ...request, status: "submitted" }));
  mocks.launch.mockResolvedValue(AsyncResult.success({ ok: true }));
  mocks.getPreviewUrl.mockResolvedValue(AsyncResult.success(null));
}

it("validates required inputs and submits typed defaults and a freeform note", async () => {
  setup();
  await using screen = await render(
    <OperatorRequestCard
      environmentId={environmentId}
      request={{
        ...request,
        surfaces: {
          inlineForm: {
            allowFreeformNote: true,
            fields: [
              { id: "name", label: "Name", type: "text", required: true },
              { id: "description", label: "Description", type: "textarea", defaultValue: "Draft" },
              {
                id: "level",
                label: "Level",
                type: "select",
                options: [{ value: "low", label: "Low" }],
                defaultValue: "low",
              },
              {
                id: "regions",
                label: "Regions",
                type: "multiselect",
                options: [{ value: "west", label: "West" }],
                defaultValue: ["west"],
              },
              {
                id: "notify",
                label: "Notify?",
                type: "boolean",
                required: true,
                defaultValue: false,
              },
            ],
          },
        },
      }}
    />,
  );
  await screen.getByRole("button", { name: "Submit", exact: true }).click();
  expect(mocks.answer).not.toHaveBeenCalled();
  await screen.getByRole("textbox", { name: "Name", exact: true }).fill("Can");
  await screen.getByLabelText("Note (optional)").fill("Looks good");
  await screen.getByRole("button", { name: "Submit", exact: true }).click();
  await expect.element(screen.getByText("Submitted", { exact: true })).toBeInTheDocument();
  expect(mocks.answer).toHaveBeenCalledWith({
    environmentId,
    input: {
      requestId: request.requestId,
      threadId,
      status: "submitted",
      decidedVia: "inline",
      answers: {
        name: "Can",
        description: "Draft",
        level: "low",
        regions: ["west"],
        notify: false,
      },
      note: "Looks good",
    },
  });
});

it("submits a quick action independently of incomplete form fields", async () => {
  setup();
  await using screen = await render(
    <OperatorRequestCard
      environmentId={environmentId}
      request={{
        ...request,
        surfaces: {
          inlineForm: {
            fields: [{ id: "name", label: "Name", type: "text", required: true }],
            quickActions: [
              { id: "approve", label: "Approve", style: "primary", payload: { approved: true } },
            ],
          },
        },
      }}
    />,
  );
  await screen.getByRole("button", { name: "Approve" }).click();
  await expect.element(screen.getByText("Submitted", { exact: true })).toBeInTheDocument();
  expect(mocks.answer).toHaveBeenCalledWith({
    environmentId,
    input: {
      requestId: request.requestId,
      threadId,
      status: "submitted",
      decidedVia: "inline",
      actionId: "approve",
      answers: { approved: true },
    },
  });
});

it.each([
  { kind: "custom", surfaces: undefined },
  {
    kind: "vagrant",
    surfaces: {
      inlineForm: { fields: [{ id: "name", label: "Name", type: "text", required: true }] },
    },
  },
] as const)("allows decline without filling out a $kind request", async ({ kind, surfaces }) => {
  setup();
  mocks.answer.mockResolvedValue(AsyncResult.success({ ...request, status: "declined" }));
  await using screen = await render(
    <OperatorRequestCard environmentId={environmentId} request={{ ...request, kind, surfaces }} />,
  );
  await screen.getByRole("button", { name: "Decline" }).click();
  await expect.element(screen.getByText("Declined", { exact: true })).toBeInTheDocument();
  expect(mocks.answer).toHaveBeenCalledWith({
    environmentId,
    input: { requestId: request.requestId, threadId, status: "declined", decidedVia: "inline" },
  });
});

it("opens the tokenized preview externally and copies the CLI command", async () => {
  setup();
  const url = "http://127.0.0.1:4321/review?token=test";
  mocks.getPreviewUrl.mockResolvedValue(AsyncResult.success(url));
  const openExternal = vi.fn().mockResolvedValue(true);
  using _desktop = stubGlobal("desktopBridge", {
    getHostEnvironmentId: async () => environmentId,
    openExternal,
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  using _copy = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
  await using screen = await render(
    <OperatorRequestCard
      environmentId={environmentId}
      request={{
        ...request,
        kind: "agenix",
        privilege: "fido2-user",
        surfaces: {
          previewAvailable: true,
          cliCommand: "example attend",
        },
      }}
    />,
  );
  await expect.element(screen.getByText("Agenix · FIDO2 User")).toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Open in Vagrant Desktop" }))
    .not.toBeInTheDocument();
  expect(mocks.getPreviewUrl).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Prepare interactive preview" }).click();
  const launch = screen.getByRole("button", { name: "Open preview in browser" });
  await expect.element(launch).toBeEnabled();
  expect(openExternal).not.toHaveBeenCalled();
  expect(screen.container.innerHTML).not.toContain("token=test");
  await launch.click();
  await expect.poll(() => openExternal.mock.calls).toEqual([[url]]);
  expect(mocks.getPreviewUrl).toHaveBeenCalledWith({
    environmentId,
    input: { requestId: request.requestId, threadId },
  });
  await screen.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.element(screen.getByText("Copied", { exact: true })).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith("example attend");
});

it.each([null, "javascript:alert(1)"])(
  "does not open a missing or unsafe local preview: %s",
  async (url) => {
    setup();
    const openExternal = vi.fn();
    using _desktop = stubGlobal("desktopBridge", {
      getHostEnvironmentId: async () => environmentId,
      openExternal,
    });
    mocks.getPreviewUrl.mockResolvedValue(AsyncResult.success(url));
    await using screen = await render(
      <OperatorRequestCard
        environmentId={environmentId}
        request={{ ...request, surfaces: { previewAvailable: true } }}
      />,
    );
    await screen.getByRole("button", { name: "Prepare interactive preview" }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        url === null
          ? "The interactive preview is no longer available."
          : "The interactive preview is not reachable from your browser.",
      );
    expect(openExternal).not.toHaveBeenCalled();
  },
);

it.each(["web browser", "desktop connected to another host"])(
  "does not fetch or open a tokenized preview in a %s",
  async (client) => {
    setup();
    expect(window.location.hostname).toMatch(/^(?:localhost|127\.0\.0\.1)$/);
    mocks.getPreviewUrl.mockResolvedValue(
      AsyncResult.success("http://127.0.0.1:4321/review?token=test"),
    );
    const openExternal = vi.fn();
    using _desktop = stubGlobal(
      "desktopBridge",
      client === "web browser"
        ? undefined
        : { getHostEnvironmentId: async () => "another-host", openExternal },
    );
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    await using screen = await render(
      <OperatorRequestCard
        environmentId={environmentId}
        request={{ ...request, surfaces: { previewAvailable: true } }}
      />,
    );
    await screen.getByRole("button", { name: "Prepare interactive preview" }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The interactive preview is not reachable from your browser.");
    expect(mocks.getPreviewUrl).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  },
);

it("offers desktop launch only for the local environment and shows the result", async () => {
  setup();
  using _desktop = stubGlobal("desktopBridge", {});
  const desktopRequest = {
    ...request,
    surfaces: { desktopAction: { kind: "vagrant", requestId: "desktop" } },
  } satisfies OperatorRequestRecord;
  await using screen = await render(
    <OperatorRequestCard environmentId={environmentId} request={desktopRequest} />,
  );
  await expect.element(screen.getByText("Vagrant · User")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Open in Vagrant Desktop" }).click();
  await expect.element(screen.getByText("Vagrant Desktop opened.")).toBeInTheDocument();
  await screen.rerender(
    <OperatorRequestCard environmentId={EnvironmentId.make("remote")} request={desktopRequest} />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Open in Vagrant Desktop" }))
    .not.toBeInTheDocument();
});

it("renders inherited fork requests without action controls even when permitted", async () => {
  setup();
  using _desktop = stubGlobal("desktopBridge", {});
  await using screen = await render(
    <OperatorRequestCard
      local={false}
      environmentId={environmentId}
      request={{
        ...request,
        surfaces: {
          inlineForm: { allowFreeformNote: true },
          previewAvailable: true,
          desktopAction: { kind: "vagrant", requestId: "desktop" },
        },
      }}
    />,
  );
  await expect.element(screen.getByText(request.title)).toBeInTheDocument();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("shows the terminal receipt without editable controls", async () => {
  setup();
  await using screen = await render(
    <OperatorRequestCard
      environmentId={environmentId}
      request={{
        ...request,
        kind: "ops",
        privilege: "elevated-external",
        status: "declined",
        surfaces: { inlineForm: {} },
        receipt: {
          status: "declined",
          decidedVia: "cli",
          decidedAt: createdAt,
          summary: "Change rejected",
          actionId: "reject",
          receiptPath: "/receipt.json",
          artifacts: [{ label: "Report", path: "/report.txt", sha256: "abcdef0123456789" }],
        },
      }}
    />,
  );
  for (const text of [
    "Ops · External Elevated",
    "Declined",
    "CLI",
    "Change rejected",
    "reject",
    "/receipt.json",
    "Report",
    "/report.txt",
    "abcdef012345…",
  ]) {
    await expect.element(screen.getByText(text, { exact: true })).toBeInTheDocument();
  }
  expect(screen.container.querySelector("time")?.dateTime).toBe(createdAt);
  await expect
    .element(screen.getByRole("button", { name: /submit|decline/i }))
    .not.toBeInTheDocument();
});
