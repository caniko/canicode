import { DEFAULT_BUDGET, ModelRoleId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { PlanSource, type PlanSourceProps } from "./PlanSource";

const promptConfig: PlanSourceProps["promptConfig"] = {
  roles: [ModelRoleId.make("planner")],
  budget: DEFAULT_BUDGET,
  reviewPolicy: {
    freshContext: true,
    inputs: ["acceptance", "ownedDiff", "testOutput"],
    maxPasses: 1,
    maxFixCycles: 2,
  },
  handoffMaxWords: 250,
};

function Editor(props: Partial<PlanSourceProps>) {
  const [source, setSource] = useState("Original plan");
  return (
    <PlanSource
      source={source}
      diagnostics={[]}
      jumpToSpan={null}
      promptConfig={promptConfig}
      onSourceChange={setSource}
      onOpenPlanningDraft={() => expect.fail("Unexpected draft")}
      {...props}
    />
  );
}

it("imports Markdown from the picker and replaces it with a dropped text file", async () => {
  await using screen = await render(<Editor />);
  const editor = screen.getByRole("textbox", { name: "Plan Markdown" });
  const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const markdown = "## A. Goal\n\n  Keep spaces  \n";
  await userEvent.upload(picker, new File([markdown], "plan.md"));
  await expect.element(editor).toHaveValue(markdown);

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["## B. Tasks"], "next.txt"));
  await act(() => {
    editor.element().dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer }));
  });
  await expect.element(editor).toHaveValue("## B. Tasks");
});

it("rejects oversized UTF-8 files and edits without replacing or truncating the plan", async () => {
  await using screen = await render(<Editor />);
  const editor = screen.getByRole("textbox", { name: "Plan Markdown" });
  const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const oversized = "é".repeat(256 * 1024) + "x";
  await userEvent.upload(picker, new File([oversized], "plan.md"));
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toContain("512 KiB");
  await expect.element(editor).toHaveValue("Original plan");
  await editor.fill("Revised");
  await expect.element(alert).not.toBeInTheDocument();
  await editor.fill(oversized);
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toContain("512 KiB");
  await expect.element(editor).toHaveValue("Revised");
});

it("focuses and reveals the diagnostic's UTF-16 range across CRLF lines", async () => {
  const prefix = "Section A\r\n".repeat(80) + "\u{1D11E} ";
  const source = `${prefix}invalid value\r\n`;
  await using screen = await render(<Editor source={source} />);
  await screen.rerender(
    <Editor
      source={source}
      jumpToSpan={{ start: prefix.length, end: prefix.length + 7, line: 81 }}
    />,
  );
  const editor = screen.getByRole("textbox", { name: "Plan Markdown" });
  await expect.element(editor).toHaveFocus();
  const field = editor.element() as HTMLTextAreaElement;
  expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("invalid");
  expect(field.scrollTop).toBeGreaterThan(0);
});

it("copies the regenerated prompt and opens only a draft without submitting", async () => {
  const opening = Promise.withResolvers<void>();
  const openDraft = vi.fn(() => opening.promise);
  const submit = vi.fn((event: React.SubmitEvent<HTMLFormElement>) => event.preventDefault());
  await using screen = await render(
    <form onSubmit={submit}>
      <Editor onOpenPlanningDraft={openDraft} />
    </form>,
  );
  const writing = Promise.withResolvers<void>();
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(writing.promise);
  await screen.getByText("Planning prompt generator").click();
  const preview = screen.getByRole("textbox", { name: "Planning prompt" });
  const regenerate = screen.getByRole("button", { name: "Regenerate" });
  const draft = screen.getByRole("button", { name: "Open planning draft" });
  await screen.getByRole("textbox", { name: /Goal/ }).fill("Split the importer");
  await screen.getByRole("textbox", { name: /Repository context/ }).fill("Use packages/shared");
  const target = screen.getByRole("spinbutton", { name: "Target" });
  await target.fill("999999");
  await expect.element(regenerate).toBeDisabled();
  await expect.element(draft).toBeDisabled();
  await target.fill("123456");
  await regenerate.click();
  const prompt = (preview.element() as HTMLTextAreaElement).value;
  expect(prompt).toContain("Split the importer");
  expect(prompt).toContain("Use packages/shared");
  expect(prompt.replaceAll(",", "")).toContain("123456");
  await screen.getByRole("button", { name: "Copy planning prompt" }).click();
  expect(copy).toHaveBeenCalledExactlyOnceWith(prompt);
  expect(openDraft).not.toHaveBeenCalled();
  await expect.element(draft).toBeDisabled();
  await act(() => writing.resolve());
  await draft.click();
  expect(openDraft).toHaveBeenCalledExactlyOnceWith(prompt);
  await expect.element(draft).toBeDisabled();
  await act(() => opening.resolve());
  await expect.element(draft).toBeEnabled();
  expect(submit).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("textbox", { name: "Plan Markdown" }))
    .toHaveValue("Original plan");
});
