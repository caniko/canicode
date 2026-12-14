import { EnvironmentId, ThreadId, type WorkspaceEnvironmentSnapshot } from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const rpc = vi.hoisted(() => ({
  review: vi.fn<() => Promise<AtomCommandResult<WorkspaceEnvironmentSnapshot, unknown>>>(),
  approve: vi.fn((_registry: unknown, _command: unknown, _target: unknown) =>
    Promise.resolve({ _tag: "Success", value: snapshot }),
  ),
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: rpc.approve as never,
}));
vi.mock(import("../state/workspaceEnvironment"), async () => {
  const { Atom } = await import("effect/reactivity");
  const granted = Atom.make(true);
  return {
    workspaceEnvironment: { approveWorkspaceEnvironmentCommand: "approve" },
    workspaceEnvironmentReviewPermissionAtoms: () => ({ read: granted, approve: granted }),
    readWorkspaceEnvironmentForReview: rpc.review,
    useWorkspaceEnvironmentReviewPermission: () => true,
  } as never;
});

import { act, render } from "../../test/render";
import { openWorktreeEnvrcApproval } from "../worktreeEnvrcApproval";
import { WorktreeEnvrcApprovalDialogHost } from "./WorktreeEnvrcApprovalDialogHost";

const environmentId = EnvironmentId.make("review-host");
const target = {
  environmentId,
  input: {
    cwd: "/worktrees/feature",
    providerRoot: "/fallback",
    threadId: ThreadId.make("task-folder-thread"),
  },
};
const snapshot = {
  cwd: target.input.cwd,
  canonicalCwd: target.input.cwd,
  providerRoot: "/primary",
  canApprove: true,
  status: "denied",
} as const;

it("does not offer approval without a review and sends only the revision shown after retry", async () => {
  const review = {
    rcPath: "/worktrees/feature/.envrc",
    rcRevision: "b".repeat(64),
    rcPreview: "export FEATURE=1",
    truncated: false,
    matchesProvider: false,
    diffPreview: "+export FEATURE=1",
  };
  rpc.approve.mockClear();
  rpc.review
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.success(snapshot))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Review RPC failed"))))
    .mockResolvedValueOnce(AsyncResult.success({ ...snapshot, review }));
  // The host is mounted at the app root and has no route dependencies.
  await using _screen = await render(<WorktreeEnvrcApprovalDialogHost />, { router: false });
  await act(() => openWorktreeEnvrcApproval(target));

  const approve = page.getByRole("button", { name: "Approve .envrc", exact: true });
  const unavailable = page.getByRole("alert");
  await expect
    .element(unavailable)
    .toHaveTextContent("Could not load a review of this .envrc. Nothing was approved.");
  await expect.element(approve).toBeDisabled();
  await act(() => openWorktreeEnvrcApproval(target));
  await expect.element(unavailable).toBeVisible();
  await expect.element(approve).toBeDisabled();
  expect(rpc.approve).not.toHaveBeenCalled();

  await userEvent.click(page.getByRole("button", { name: "Review again" }));
  await expect.element(page.getByText(review.diffPreview)).toBeVisible();
  await expect.element(page.getByText(snapshot.providerRoot, { exact: true })).toBeVisible();
  await expect
    .element(page.getByText(target.input.providerRoot, { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("This .envrc was previously denied.")).toBeVisible();
  const pending = Promise.withResolvers<{ _tag: string; value: typeof snapshot }>();
  rpc.approve.mockReturnValueOnce(pending.promise);
  await userEvent.click(approve);
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(rpc.approve.mock.calls.map((call) => call[2])).toEqual([
    {
      environmentId,
      input: {
        ...target.input,
        expectedRcPath: review.rcPath,
        expectedRcRevision: review.rcRevision,
      },
    },
  ]);
  pending.resolve({ _tag: "Success", value: snapshot });
  await pending.promise;
});
