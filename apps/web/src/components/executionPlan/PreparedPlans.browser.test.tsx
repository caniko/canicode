// The dialog needs its stacking styles above Base UI's inert backdrop.
import "~/index.css";

import {
  DEFAULT_BUDGET,
  EnvironmentId,
  ExecutionPlanStaleResolutionError,
  ModelRoleId,
  PlanId,
  PlanThreadId,
  ProjectId,
  ProviderInstanceId,
  type ExecutionPlansCheckResult,
  type ParseDiagnostic,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";
import { consumePlanImport, stagePlanImport } from "./planImport";
import { PrepareConfirmDialog } from "./PrepareConfirmDialog";
import { PreparedPlans } from "./PreparedPlans";

const scope = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("project-1"),
};

describe("plan imports", () => {
  it("keeps large Markdown intact, isolated by token and consumable only once", () => {
    const plan = { ...scope, source: `# Private plan\r\n${"a".repeat(40_000)}\n`, origin: "chat" };
    const token = stagePlanImport(plan);
    const other = stagePlanImport({ ...plan, source: "another draft" });
    expect(token.length).toBeLessThan(128);
    expect(token).not.toContain("Private");
    expect(consumePlanImport(token, scope)).toEqual(plan);
    expect(consumePlanImport(token, scope)).toBeNull();
    expect(consumePlanImport(other, scope)?.source).toBe("another draft");
  });

  it("discards tokens read from a different environment or project", () => {
    for (const mismatch of [
      { ...scope, environmentId: EnvironmentId.make("remote") },
      { ...scope, projectId: ProjectId.make("project-2") },
    ]) {
      const token = stagePlanImport({ ...scope, source: "private", origin: "chat" });
      expect(consumePlanImport(token, mismatch)).toBeNull();
      expect(consumePlanImport(token, scope)).toBeNull();
    }
  });

  it("rejects expired imports even before a throttled cleanup timer runs", () => {
    using _timers = fakeTimers();
    vi.setSystemTime(0);
    const token = stagePlanImport({ ...scope, source: "abandoned", origin: "chat" });
    vi.setSystemTime(300_000);
    expect(consumePlanImport(token, scope)).toBeNull();
  });
});

it("inspects, clones and deletes by snapshot ID, independent of the active snapshot", async () => {
  const first = {
    ...scope,
    planId: PlanId.make("one"),
    title: "Initial plan",
    threadCount: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    compiled: {
      waves: [[PlanThreadId.make("T1"), PlanThreadId.make("T2")], [PlanThreadId.make("T3")]],
    },
  };
  const second = {
    ...first,
    title: "Revised plan",
    planId: PlanId.make("two"),
    threadCount: 1,
    compiled: { waves: [[PlanThreadId.make("T1")]] },
  };
  const actions = {
    onOpen: vi.fn(),
    onCloneToDraft: vi.fn(),
    onDelete: vi.fn(),
    onLoadMore: vi.fn(),
  };
  await using screen = await render(
    <PreparedPlans
      summaries={[first, second]}
      activePreparedId={first.planId}
      hasMore
      {...actions}
    />,
  );
  await expect.element(screen.getByText("2 waves")).toBeVisible();
  await expect.element(screen.getByText("1 wave", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("3 threads")).toBeVisible();
  await expect.element(screen.getByText("1 thread", { exact: true })).toBeVisible();
  const row = screen.getByRole("group", { name: second.title });
  await row.getByRole("button", { name: "Inspect" }).click();
  expect(actions.onOpen).toHaveBeenCalledWith(second.planId);
  await row.getByRole("button", { name: "Clone to draft" }).click();
  expect(actions.onCloneToDraft).toHaveBeenCalledWith(second.planId);
  expect(actions.onDelete).not.toHaveBeenCalled();
  await screen
    .getByRole("group", { name: first.title })
    .getByRole("button", { name: "Delete" })
    .click();
  expect(actions.onDelete).toHaveBeenCalledWith(first.planId);
  expect(actions.onCloneToDraft).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Load more" }).click();
  expect(actions.onLoadMore).toHaveBeenCalledTimes(1);
});

function checkedGraph(): ExecutionPlansCheckResult {
  const id = PlanThreadId.make("T1");
  const runRole = ModelRoleId.make("worker_standard");
  const reviewRole = ModelRoleId.make("reviewer_standard");
  const span = { start: 0, end: 1, line: 1 };
  const bindings: ExecutionPlansCheckResult["bindings"] = [
    {
      threadId: id,
      run: {
        role: runRole,
        source: "workspace",
        selection: { instanceId: ProviderInstanceId.make("local"), model: "worker/model" },
        effort: "medium",
        freshContext: true,
      },
      review: {
        role: reviewRole,
        source: "thread",
        selection: {
          instanceId: ProviderInstanceId.make("remote"),
          model: "review/model",
          options: [{ id: "fast", value: false }],
        },
        effort: "high",
        freshContext: true,
      },
    },
  ];
  return {
    bindings,
    diagnostics: [],
    rolesRevision: 1,
    policySnapshot: null,
    graph: {
      document: {
        title: "Refactor routing",
        budget: DEFAULT_BUDGET,
        roles: [],
        threads: [
          {
            id,
            displayLabel: "Thread 1",
            title: "Separate routes",
            section: "C",
            kind: "micro",
            declaredWave: null,
            dependsOn: [],
            ownedFiles: [],
            readOnlyRefs: [],
            estPeakContext: 1000,
            runRole,
            reviewRole,
            reviewFresh: true,
            runWhy: "",
            reviewWhy: "",
            prompt: "Split the router.",
          },
        ],
        sourceMap: {
          sectionA: span,
          threads: [{ section: span, header: span, metadata: span, prompt: span, fields: {} }],
        },
      },
      analysis: {
        waves: [[id]],
        edges: [],
        initialFrontier: [id],
        criticalPath: [id],
        maxParallelism: 1,
      },
    },
  };
}

it("allows explicit confirmation with warnings, but blocks missing and stale bindings", async () => {
  const warning: ParseDiagnostic = {
    code: "budget",
    severity: "warning",
    line: 3,
    column: 1,
    message: "Near context target",
    fix: "Consider splitting the thread.",
  };
  const props = {
    open: true,
    graph: checkedGraph(),
    submitting: false,
    warnings: [warning, { ...warning, line: 7, message: "Large review context" }],
    staleError: null,
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
  };
  await using screen = await render(<PrepareConfirmDialog {...props} />);
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText(/does not launch threads or modify Git/)).toBeVisible();
  await expect.element(dialog.getByText("Near context target")).toBeVisible();
  await expect.element(dialog.getByText("Large review context")).toBeVisible();
  const [run, review] = dialog.element().querySelectorAll("dd");
  expect(run?.textContent).toMatch(/worker_standard.*local.*worker\/model.*medium/);
  expect(review?.textContent).toMatch(/reviewer_standard.*remote.*review\/model.*high.*fast=false/);
  const confirm = dialog.getByRole("button", { name: "Prepare plan" });
  expect(props.onConfirm).not.toHaveBeenCalled();
  await confirm.click();
  expect(props.onConfirm).toHaveBeenCalledTimes(1);
  await screen.rerender(<PrepareConfirmDialog {...props} submitting />);
  await expect.element(dialog.getByRole("button", { name: "Preparing…" })).toBeDisabled();
  await screen.rerender(
    <PrepareConfirmDialog
      {...props}
      graph={{ ...props.graph, diagnostics: [{ ...warning, severity: "error" }] }}
    />,
  );
  await expect.element(confirm).toBeDisabled();
  await screen.rerender(
    <PrepareConfirmDialog {...props} graph={{ ...props.graph, bindings: [] }} />,
  );
  await expect.element(confirm).toBeDisabled();
  const swapped = props.graph.bindings.map(({ threadId, run, review }) => ({
    threadId,
    run: review,
    review: run,
  }));
  await screen.rerender(
    <PrepareConfirmDialog {...props} graph={{ ...props.graph, bindings: swapped }} />,
  );
  await expect.element(confirm).toBeDisabled();
  const staleError = new ExecutionPlanStaleResolutionError({
    reason: "rolesRevision",
    detail: "Role defaults changed on the server.",
  });
  await screen.rerender(<PrepareConfirmDialog {...props} staleError={staleError} />);
  await expect.element(dialog.getByText("Model roles changed")).toBeVisible();
  await expect.element(dialog.getByText(staleError.detail)).toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(props.onCancel).toHaveBeenCalledTimes(1);
  expect(props.onConfirm).toHaveBeenCalledTimes(1);
});
