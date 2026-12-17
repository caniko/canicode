import "~/index.css";
import {
  AutopilotStart,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type AutopilotSuggestion,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { AutopilotForm, SettlementReview } from "./AutopilotDialog";

const decodeStart = Schema.decodeUnknownSync(AutopilotStart);

it.each([390, 1440])(
  "requires fresh full-access consent after removing a thread at %i px",
  async (width) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 844);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const instanceId = ProviderInstanceId.make("ohmypi");
    const initial = ["Review inbox", "Workspace"].map((title) => ({
      threadId: ThreadId.make(title),
      project: "Workspace",
      loop: false,
      thread: {
        title,
        projectId: ProjectId.make("workspace"),
        latestRun: null,
        providerInstanceId: instanceId,
        runtimeMode: "full-access" as const,
        modelSelection: { instanceId, model: "openai-codex/gpt-6.3-astra" },
      },
    }));
    const starts: AutopilotStart[] = [];
    await using _screen = await render(
      <Dialog open>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Start Autopilot</DialogTitle>
          </DialogHeader>
          <AutopilotForm
            initial={initial}
            previous={null}
            expectedShiftId={null}
            disabled={false}
            problem={null}
            onStart={(input) => starts.push(input)}
          />
        </DialogPopup>
      </Dialog>,
      { router: false },
    );
    const start = page.getByRole("button", { name: "Start Autopilot" });
    const ack = page.getByRole("checkbox", { name: /full access/ });
    const unlimited = page.getByRole("checkbox", { name: "No time limit" });
    const minutes = page.getByRole("spinbutton", { name: "Minutes" });
    await expect.element(start).toBeDisabled();
    await ack.click();
    await expect.element(start).toBeEnabled();
    await page.getByRole("button", { name: "Remove" }).first().click();
    await expect.element(ack).not.toBeChecked();
    await expect.element(start).toBeDisabled();
    await ack.click();
    expect(page.getByRole("textbox").elements()).toHaveLength(0);
    await minutes.fill("");
    await expect.element(start).toBeDisabled();
    await minutes.fill("2880");
    await start.click();
    expect(starts).toMatchObject([
      {
        acknowledgeFullAccess: true,
        durationMinutes: 2880,
        scope: "thread",
        members: [{ threadId: "Workspace" }],
      },
    ]);
    await unlimited.click();
    await expect.element(minutes).toBeDisabled();
    await expect.element(ack).not.toBeChecked();
    await expect.element(start).toBeDisabled();
    await ack.click();
    await start.click();
    expect(starts[1]?.durationMinutes).toBeNull();
    expect(starts[1]?.shiftId).not.toBe(starts[0]?.shiftId);
    await unlimited.click();
    await expect.element(minutes).toHaveValue(2880);
    const dialog = page.getByRole("dialog").element();
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);
  },
);

it.each([390, 1440])(
  "shows a solution per thread and drafts only selected continuations at %i px",
  async (width) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 844);
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const rows = (
      [
        [
          "continue",
          "Offline recovery",
          "One case still fails.",
          "Verify recovery after an interrupted import.",
        ],
        [
          "settle",
          "Workspace search",
          "All search cases passed.",
          "Confirm the results and mark settled.",
        ],
        ["wait", "Build status", "A build is running.", "Check the final build result."],
        ["review", "Access request", "A decision is pending.", "Review the requested access."],
      ] as const
    ).map(([action, title, reason, next], i): AutopilotSuggestion => ({
      threadId: ThreadId.make(`thread-${i}`),
      projectId: ProjectId.make("example"),
      total: 4,
      title,
      action,
      reason,
      next,
      runtimeMode: "full-access",
      expectedRunId: null,
    }));
    const drafts: AutopilotSuggestion[][] = [];
    const panel = (reviewing: boolean) => (
      <Dialog open>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Settlement suggestions</DialogTitle>
          </DialogHeader>
          <SettlementReview
            rows={reviewing ? rows.slice(0, 2) : rows}
            environmentId={EnvironmentId.make("example")}
            reviewing={reviewing}
            failed={false}
            canDraft
            onDraft={(picked) => drafts.push(picked)}
          />
        </DialogPopup>
      </Dialog>
    );
    await using screen = await render(panel(true));
    await expect.element(page.getByRole("status")).toHaveTextContent("2 of 4 reviewed");
    const edit = page.getByRole("button", { name: "Configure shift (1)" });
    await expect.element(edit).toBeEnabled();
    await edit.click();
    expect(drafts).toEqual([[rows[0]]]);
    await screen.rerender(panel(false));
    for (const row of rows) {
      await expect.element(page.getByRole("link", { name: row.title })).toBeVisible();
      await expect.element(page.getByText(row.next)).toBeVisible();
    }
    expect(page.getByRole("checkbox").elements()).toHaveLength(0);
    const dialog = page.getByRole("dialog").element();
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);
    expect(drafts).toEqual([[rows[0]]]);
    await edit.click();
    expect(drafts).toEqual([[rows[0]], [rows[0]]]);
  },
);

it("accepts more than twenty threads without increasing parallelism", async () => {
  const instanceId = ProviderInstanceId.make("ohmypi");
  const initial = Array.from({ length: 25 }, (_, index) => ({
    threadId: ThreadId.make(`worker-${index}`),
    project: "Workspace",
    loop: false,
    thread: {
      title: `Case ${index}`,
      projectId: ProjectId.make("workspace"),
      latestRun: null,
      providerInstanceId: instanceId,
      runtimeMode: "full-access" as const,
      modelSelection: { instanceId, model: "default" },
    },
  }));
  const starts: AutopilotStart[] = [];
  await using _screen = await render(
    <Dialog open>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Start Autopilot</DialogTitle>
        </DialogHeader>
        <AutopilotForm
          initial={initial}
          previous={null}
          expectedShiftId={null}
          disabled={false}
          problem={null}
          onStart={(value) => starts.push(value)}
        />
      </DialogPopup>
    </Dialog>,
    { router: false },
  );
  await page.getByRole("checkbox", { name: /full access/ }).click();
  await page.getByRole("button", { name: "Start Autopilot" }).click();
  const input = decodeStart(starts[0]);
  expect(input.members.map((row) => row.threadId)).toEqual(initial.map((row) => row.threadId));
  expect(input.concurrency).toBe(2);
});
