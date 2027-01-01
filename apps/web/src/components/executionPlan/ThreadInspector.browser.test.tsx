import "~/index.css";

import {
  DEFAULT_BUDGET,
  ModelRoleId,
  PlanThreadId,
  ProviderInstanceId,
  type Pin,
  type ThreadNode,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadInspector, type ThreadInspectorProps } from "./ThreadInspector";

const t1 = PlanThreadId.make("T1");
const t2 = PlanThreadId.make("T2");
const t3 = PlanThreadId.make("T3");
const t4 = PlanThreadId.make("T4");
const instanceId = ProviderInstanceId.make("local");
const pin: Pin = [instanceId, "vendor/worker", "high"];
const thread: ThreadNode = {
  id: t2,
  displayLabel: "Thread 2",
  title: "Build the editor",
  section: "C",
  kind: "micro",
  declaredWave: null,
  dependsOn: [t1],
  ownedFiles: ["editor.tsx"],
  readOnlyRefs: ["types.ts"],
  estPeakContext: 120000,
  prompt: "Implement the drawer.",
  runRole: ModelRoleId.make("worker_standard"),
  reviewRole: ModelRoleId.make("reviewer_standard"),
  reviewFresh: true,
  runWhy: "Local model.\n  Keep spacing.",
  reviewWhy: "Independent review.",
};

function fixture(current = thread) {
  const threads = [
    { ...thread, id: t1, title: "Types", ownedFiles: ["types.ts"], dependsOn: [] },
    current,
    { ...thread, id: t3, title: "Layout", ownedFiles: ["layout.ts"], dependsOn: [] },
    { ...thread, id: t4, title: "Integrate", ownedFiles: ["app.ts"], dependsOn: [t2] },
  ];
  const span = { start: 0, end: 0, line: 1 };
  return {
    open: true,
    thread: current,
    draftRevision: 7,
    graph: {
      document: {
        title: "Editor",
        budget: DEFAULT_BUDGET,
        threads,
        roles: [{ role: thread.runRole, pin }],
        sourceMap: {
          sectionA: span,
          threads: threads.map(() => ({
            section: span,
            header: span,
            metadata: span,
            prompt: span,
            fields: {},
          })),
        },
      },
      analysis: {
        edges: [
          { from: t1, to: t2 },
          { from: t2, to: t4 },
        ],
        waves: [[t1, t3], [t2], [t4]],
        criticalPath: [t1, t2, t4],
        initialFrontier: [t1, t3],
        maxParallelism: 2,
      },
      assignments: {
        [t2]: {
          run: null,
          review: {
            role: thread.reviewRole,
            source: "workspace",
            selection: { instanceId, model: "vendor/reviewer" },
            effort: "low",
            freshContext: true,
          },
        },
      },
    },
    catalog: [
      {
        instanceId,
        model: pin[1],
        optionDescriptors: [
          {
            id: "thinking",
            label: "Effort",
            role: "reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    ],
    onApplyPatch: vi.fn(),
    onDirtyChange: vi.fn(),
    onClose: vi.fn(),
  } satisfies ThreadInspectorProps;
}

const apply = page.getByRole("button", { name: "Apply changes" });

it("shows the computed wave, direct links, exact routing and locked review isolation", async () => {
  await using _screen = await render(<ThreadInspector {...fixture()} />);
  await expect.element(page.getByRole("dialog", { name: "Thread T2" })).toBeVisible();
  await expect.element(page.getByText("micro · Wave 2")).toBeVisible();
  await expect.element(page.getByText("Downstream: T4")).toBeVisible();
  await expect.element(page.getByText("Fresh context locked")).toBeVisible();
  expect(page.getByRole("checkbox").query()).toBeNull();
  expect(page.getByRole("switch").query()).toBeNull();
  await expect.element(page.getByText("local / vendor/worker · high")).toBeVisible();
  await expect.element(page.getByText("local / vendor/reviewer · low")).toBeVisible();
  expect(page.getByText(/Local model/).element().textContent).toBe(thread.runWhy);
  expect(page.getByText(thread.reviewWhy).element().textContent).toBe(thread.reviewWhy);
  await expect.element(apply).toBeDisabled();
});

it("ignores formatting-only edits and shows unresolved roles without guessing from the catalog", async () => {
  const props = fixture();
  const { document, analysis } = props.graph;
  await using _screen = await render(<ThreadInspector {...props} graph={{ document, analysis }} />);
  await expect.element(page.getByText("No resolved model for reviewer_standard.")).toBeVisible();
  await page.getByRole("textbox", { name: "Owned files" }).fill("editor.tsx\n");
  await page.getByRole("textbox", { name: "Read-only references" }).fill(" types.ts ");
  await page.getByRole("textbox", { name: "Estimated peak context" }).fill("0120000");
  await expect.element(apply).toBeDisabled();
  expect(props.onDirtyChange).not.toHaveBeenCalledWith(true);
  await page.getByRole("textbox", { name: "Title" }).fill("Edit title");
  await apply.click();
  expect(props.onApplyPatch).toHaveBeenCalledWith({
    type: "thread",
    id: t2,
    baseRevision: 7,
    patch: { title: "Edit title" },
  });
});

it("reports every unordered owner of a newly claimed file", async () => {
  const props = fixture({ ...thread, dependsOn: [] });
  const graph = props.graph;
  const threads = graph.document.threads.map((node) =>
    node.id === t1 || node.id === t3 ? { ...node, ownedFiles: ["shared.ts"] } : node,
  );
  await using _screen = await render(
    <ThreadInspector {...props} graph={{ ...graph, document: { ...graph.document, threads } }} />,
  );
  await page.getByRole("textbox", { name: "Owned files" }).fill("shared.ts");
  await expect.element(page.getByText("shared.ts conflicts with T1.")).toBeVisible();
  await expect.element(page.getByText("shared.ts conflicts with T3.")).toBeVisible();
  await expect.element(apply).toBeDisabled();
});

it("blocks a dependency cut only when it removes the last path between other file owners", async () => {
  const props = fixture({ ...thread, dependsOn: [t1, t3] });
  const { graph } = props;
  const threads = graph.document.threads.map((node) => {
    if (node.id === t3) return { ...node, dependsOn: [t1] };
    if (node.id === t4) return { ...node, ownedFiles: ["types.ts"] };
    return node;
  });
  await using _screen = await render(
    <ThreadInspector {...props} graph={{ ...graph, document: { ...graph.document, threads } }} />,
  );
  await page.getByRole("button", { name: "Remove T1" }).click();
  await expect.element(apply).toBeEnabled();
  await page.getByRole("button", { name: "Remove T3" }).click();
  await expect
    .element(page.getByText("T1 and T4 can now edit types.ts in parallel."))
    .toBeVisible();
  await expect.element(apply).toBeDisabled();
});

it("keeps a source glob diagnostic on dependency edits and drops it when the path changes", async () => {
  const props = fixture({ ...thread, ownedFiles: ["src/*.ts"] });
  const graph: ThreadInspectorProps["graph"] = {
    ...props.graph,
    diagnostics: [
      {
        threadId: t2,
        code: "glob",
        severity: "error",
        line: 12,
        column: 3,
        message: "Invalid ownership pattern.",
        fix: "Name the file.",
      },
    ],
  };
  await using _screen = await render(<ThreadInspector {...props} graph={graph} />);
  await page.getByRole("button", { name: "Remove T1" }).click();
  const diagnostic = page.getByText("Invalid ownership pattern. Name the file.");
  await expect.element(diagnostic).toBeVisible();
  await expect.element(apply).toBeDisabled();
  await page.getByRole("textbox", { name: "Owned files" }).fill("src/editor.ts");
  await expect.element(diagnostic).not.toBeInTheDocument();
  await expect.element(apply).toBeEnabled();
});

it("validates file ownership as dependencies change and applies only edited fields", async () => {
  const props = fixture();
  await using screen = await render(<ThreadInspector {...props} />);
  const files = page.getByRole("textbox", { name: "Owned files" });
  await files.fill("*.ts\nlayout.ts");
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
  await expect.element(page.getByText(/instead of a glob/)).toBeVisible();
  await expect.element(page.getByText(/conflicts with T3/)).toBeVisible();
  await expect.element(apply).toBeDisabled();
  await files.fill("");
  await expect.element(page.getByText("0 / 5")).toBeVisible();
  await expect.element(apply).toBeDisabled();
  await files.fill("a\nb\nc\nd\ne");
  await expect.element(apply).toBeEnabled();
  await files.fill("a\nb\nc\nd\ne\nf");
  await expect.element(page.getByText("6 / 5")).toBeVisible();
  await expect.element(apply).toBeDisabled();
  await files.fill("editor.tsx\nlayout.ts");
  await page.getByRole("button", { name: "Remove T1" }).click();
  await page.getByRole("combobox", { name: "Add dependency" }).click();
  await expect
    .element(page.getByRole("option", { name: /T4/ }))
    .toHaveAttribute("aria-disabled", "true");
  await page.getByRole("option", { name: /T3/ }).click();
  await apply.click();
  expect(props.onApplyPatch).toHaveBeenCalledWith({
    type: "thread",
    id: t2,
    baseRevision: 7,
    patch: { dependsOn: [t3], ownedFiles: ["editor.tsx", "layout.ts"] },
  });
  expect(props.onClose).toHaveBeenCalledOnce();
  await screen.rerender(<ThreadInspector {...props} open={false} />);
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false);
});

it("discards the local draft on close, including formatting-only changes", async () => {
  const props = fixture();
  await using screen = await render(<ThreadInspector {...props} />);
  const files = page.getByRole("textbox", { name: "Owned files" });
  await files.fill("editor.tsx\n");
  await screen.rerender(<ThreadInspector {...props} open={false} />);
  await screen.rerender(<ThreadInspector {...props} />);
  await expect.element(files).toHaveValue("editor.tsx");
  await files.fill("changed.ts");
  await page.getByRole("button", { name: "Discard" }).click();
  expect(props.onClose).toHaveBeenCalledOnce();
  await screen.rerender(<ThreadInspector {...props} open={false} />);
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false);
  expect(props.onApplyPatch).not.toHaveBeenCalled();
});

it("pins a run model with the effort ID and clears the review override explicitly", async () => {
  const props = fixture({ ...thread, reviewModel: pin });
  await using _screen = await render(<ThreadInspector {...props} />);
  await page.getByRole("combobox", { name: "Run model", exact: true }).click();
  await page.getByRole("option", { name: "local / vendor/worker" }).click();
  await page.getByRole("combobox", { name: "Run model effort" }).click();
  await page.getByRole("option", { name: "High" }).click();
  await page.getByRole("combobox", { name: "Review model", exact: true }).click();
  await page.getByRole("option", { name: "Inherit reviewer_standard" }).click();
  await apply.click();
  expect(props.onApplyPatch).toHaveBeenCalledWith({
    type: "thread",
    id: t2,
    baseRevision: 7,
    patch: { runModel: pin, reviewModel: null },
  });
});

it("unblocks Prepare on revert and requires a reload before editing newer source", async () => {
  const props = fixture();
  await using screen = await render(<ThreadInspector {...props} />);
  const title = page.getByRole("textbox", { name: "Title" });
  await title.fill("Local");
  await title.fill(thread.title);
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false);
  await title.fill("Unapplied");
  await screen.rerender(
    <ThreadInspector {...props} draftRevision={8} thread={{ ...thread, title: "Remote" }} />,
  );
  await expect.element(title).toHaveValue("Unapplied");
  await expect.element(page.getByText(/The source changed/)).toBeVisible();
  await expect.element(apply).toBeDisabled();
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(props.onApplyPatch).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Reload" }).click();
  await expect.element(title).toHaveValue("Remote");
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false);
  await title.fill("New title");
  await page.getByRole("textbox", { name: "Read-only references" }).fill("a.ts\nb.ts");
  const peak = page.getByRole("textbox", { name: "Estimated peak context" });
  await peak.fill("-1");
  await expect.element(apply).toBeDisabled();
  await peak.fill(String(DEFAULT_BUDGET.ceiling + 1));
  await expect.element(page.getByText(/Above ceiling/)).toBeVisible();
  await expect.element(apply).toBeEnabled();
  await peak.fill("125000");
  await page.getByRole("textbox", { name: "Prompt" }).fill("New\nprompt");
  await apply.click();
  expect(props.onApplyPatch).toHaveBeenCalledWith({
    type: "thread",
    id: t2,
    baseRevision: 8,
    patch: {
      title: "New title",
      readOnlyRefs: ["a.ts", "b.ts"],
      estPeakContext: 125000,
      prompt: "New\nprompt",
    },
  });
});
