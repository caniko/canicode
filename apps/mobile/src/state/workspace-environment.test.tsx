import { EnvironmentId, ThreadId, type WorkspaceEnvironmentSnapshot } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { useWorkspaceEnvironmentReview } from "./workspace-environment";

const rpc = vi.hoisted(() => ({
  getStatus: vi.fn(),
  approve: vi.fn(),
  permissions: {} as { approve?: Atom.Writable<boolean> },
}));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: null }));
vi.mock("./backgroundTasks", () => ({ backgroundTasks: {} }));
vi.mock("@t3tools/client-runtime/state/workspaceEnvironment", async () => {
  const { Atom: testAtom } = await vi.importActual<{ Atom: typeof Atom }>("effect/reactivity");
  const readPermission = testAtom.make(true);
  const approvePermission = testAtom.make(true);
  rpc.permissions.approve = approvePermission;
  return {
    createWorkspaceEnvironmentAtoms: () => ({
      getWorkspaceEnvironmentStatusCommand: {
        run: rpc.getStatus,
        permissionAtom: () => readPermission,
      },
      approveWorkspaceEnvironmentCommand: {
        run: rpc.approve,
        permissionAtom: () => approvePermission,
      },
    }),
  };
});
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (
    _registry: unknown,
    command: { run: (input: unknown) => unknown },
    input: unknown,
  ) => command.run(input),
  squashAtomCommandFailure: (result: { cause: unknown }) => result.cause,
}));

const target = {
  environmentId: EnvironmentId.make("local"),
  input: {
    cwd: "/checkout/topic",
    providerRoot: "/checkout/main",
    threadId: ThreadId.make("task-folder-thread"),
  },
};
const review = {
  rcPath: "/checkout/topic/.envrc",
  rcRevision: "b".repeat(64),
  rcPreview: "export PROJECT_MODE=dev",
  truncated: false,
};
const denied = {
  ...target.input,
  canonicalCwd: target.input.cwd,
  status: "denied",
  canApprove: true,
  review,
} satisfies WorkspaceEnvironmentSnapshot;

async function reviewSheet() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let current: ReturnType<typeof useWorkspaceEnvironmentReview> | undefined;
  function Probe() {
    current = useWorkspaceEnvironmentReview(target);
    return null;
  }
  await act(async () => root.render(<Probe />));
  return {
    get current() {
      if (!current) throw new Error("Review did not mount");
      return current;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      rpc.getStatus.mockReset();
      rpc.approve.mockReset();
      if (rpc.permissions.approve) appAtomRegistry.set(rpc.permissions.approve, true);
      vi.unstubAllGlobals();
    },
  };
}

it("approves the reviewed revision only after confirmation and rechecks permission at the click", async () => {
  rpc.getStatus.mockResolvedValue({ _tag: "Success", value: denied });
  rpc.approve.mockResolvedValue({
    _tag: "Success",
    value: { ...denied, status: "ready", canApprove: false },
  });
  using sheet = await reviewSheet();
  expect(rpc.getStatus).toHaveBeenCalledExactlyOnceWith({
    ...target,
    input: { ...target.input, includeReview: true },
  });
  expect(rpc.approve).not.toHaveBeenCalled();
  const { confirm } = sheet.current;
  const permission = rpc.permissions.approve;
  if (!confirm || !permission) throw new Error("Review was not confirmable");
  appAtomRegistry.set(permission, false);
  await act(confirm);
  expect(rpc.approve).not.toHaveBeenCalled();
  appAtomRegistry.set(permission, true);
  await act(confirm);
  expect(rpc.approve).toHaveBeenCalledExactlyOnceWith({
    ...target,
    input: {
      ...target.input,
      expectedRcPath: review.rcPath,
      expectedRcRevision: review.rcRevision,
    },
  });
  expect(sheet.current.confirm).toBeNull();
});

it.each([
  { _tag: "Failure", cause: new Error("Read failed") },
  { _tag: "Success", value: { ...denied, review: undefined } },
  { _tag: "Success", value: { ...denied, review: { ...review, truncated: true } } },
])("does not offer approval without a complete review (%#)", async (result) => {
  rpc.getStatus.mockResolvedValue(result);
  using sheet = await reviewSheet();
  expect(sheet.current.confirm).toBeNull();
  expect(rpc.approve).not.toHaveBeenCalled();
});
