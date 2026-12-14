import "~/index.css";
import { ProjectId, ProviderInstanceId, ThreadId, type AutopilotStart } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { AutopilotForm } from "./AutopilotDialog";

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
      objective: "Verify offline recovery",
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
    const outcome = page.getByRole("textbox");
    await outcome.fill("  ");
    await expect.element(start).toBeDisabled();
    await outcome.fill("  Confirm a clean restart  ");
    await minutes.fill("");
    await expect.element(start).toBeDisabled();
    await minutes.fill("2880");
    await start.click();
    expect(starts).toMatchObject([
      {
        acknowledgeFullAccess: true,
        durationMinutes: 2880,
        members: [{ threadId: "Workspace", objective: "Confirm a clean restart" }],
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
