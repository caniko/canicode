import {
  BUILTIN_MODEL_ROLES,
  DEFAULT_BUDGET,
  EnvironmentId,
  type PlanThreadId,
  ProjectId,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { PlanCanvas } from "./PlanCanvas";
import { PlanSource } from "./PlanSource";
import type { Orientation } from "./types";
import { usePlanDraft } from "./usePlanDraft";

const markdown = `# Release
## Section B — Contract
**Thread 0: Freeze**
- **Wave/Depends On:** 0 / None

\`\`\`text
Define the interface.
\`\`\`
## Section C — Micro threads
**Thread 1: Build**
- **Wave/Depends On:** 1 / T0

\`\`\`text
Build the package.
\`\`\`
**Thread 2: Ship**
- **Wave/Depends On:** 1 / T0

\`\`\`text
Ship the package.
\`\`\`
`;

const routingContext = { catalog: [], defaults: [], rolesRevision: 1, policySnapshot: null };

function Studio() {
  const [orientation, setOrientation] = useState<Orientation>("LR");
  const [selectedId, setSelectedId] = useState<PlanThreadId | null>(null);
  const { source, graph, viewModel, applyEdit } = usePlanDraft({
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("studio"),
    initialSource: "",
    routingContext,
    orientation,
  });
  return (
    <>
      <PlanSource
        source={source}
        diagnostics={viewModel?.diagnostics ?? []}
        jumpToSpan={null}
        onSourceChange={(text) => applyEdit({ type: "replace-source", source: text })}
        onOpenPlanningDraft={() => expect.fail("Unexpected planning draft")}
        promptConfig={{
          roles: BUILTIN_MODEL_ROLES,
          budget: DEFAULT_BUDGET,
          reviewPolicy: {
            freshContext: true,
            inputs: ["acceptance", "ownedDiff", "testOutput"],
            maxPasses: 1,
            maxFixCycles: 2,
          },
          handoffMaxWords: 250,
        }}
      />
      {graph && viewModel && (
        <PlanCanvas
          graph={graph}
          viewModel={viewModel}
          orientation={orientation}
          onOrientationChange={setOrientation}
          selectedId={selectedId}
          onSelect={setSelectedId}
        />
      )}
    </>
  );
}

// Native clipboard contents are shared across parallel Chromium test files.
it("pastes Markdown at the cursor without replacing the rest of the source", async () => {
  await using screen = await render(<Studio />);
  const editor = screen.getByRole("textbox", { name: "Plan Markdown" });
  await editor.fill("## A. Plan\n");
  await userEvent.keyboard(
    "{Control>}a{/Control}{Control>}c{/Control}{Control>}{End}{/Control}{Control>}v{/Control}",
  );
  await expect.element(editor).toHaveValue("## A. Plan\n## A. Plan\n");
});

it("relayouts pasted and edited dependencies without losing focus or selection", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1440, 960);
  await using screen = await render(
    <>
      <textarea aria-label="Clipboard source" defaultValue={markdown} />
      <Studio />
    </>,
  );
  const editor = screen.getByRole("textbox", { name: "Plan Markdown" });
  await screen.getByRole("textbox", { name: "Clipboard source" }).click();
  await userEvent.keyboard("{Control>}a{/Control}{Control>}c{/Control}");
  await editor.click();
  await userEvent.keyboard("{Control>}v{/Control}");
  await expect.element(editor).toHaveValue(markdown);

  const ship = screen.getByRole("button", { name: /T2.*Ship/ });
  const build = screen.getByRole("button", { name: /T1.*Build/ });
  const edges = () => screen.container.querySelectorAll("path[marker-end]");
  const crossings = () => screen.container.querySelectorAll("path[marker-end][stroke-dasharray]");
  const wave = (name: string) => screen.getByRole("heading", { name, exact: true });
  await expect.element(ship).toBeVisible();
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveAttribute("aria-invalid", "true");
  const firstWave = wave("Wave 1").element().closest("section")!;
  expect(firstWave).toContainElement(build.element());
  expect(firstWave).toContainElement(ship.element());
  expect(edges()).toHaveLength(2);
  expect(crossings()).toHaveLength(0);

  const field = editor.element() as HTMLTextAreaElement;
  const original = "1 / T0";
  const edited = "2 / T0, T1";
  const start = markdown.lastIndexOf(original);
  field.setSelectionRange(start, start + original.length);
  await userEvent.keyboard(edited);
  await expect.element(wave("Wave 2")).toBeVisible();
  await expect.element(editor).toHaveFocus();
  expect(wave("Wave 2").element().closest("section")).toContainElement(ship.element());
  expect(edges()).toHaveLength(3);
  expect(crossings()).toHaveLength(1);
  const horizontal = crossings()[0]?.getAttribute("d");
  expect(horizontal).toBeTruthy();
  field.setSelectionRange(start, start + edited.length);
  await ship.click();
  await expect.element(ship).toHaveFocus();
  await expect.element(ship).toHaveAttribute("aria-pressed", "true");
  expect(crossings()[0]?.getAttribute("data-highlight")).toBe("direct");

  for (const direction of ["Top to bottom", "Left to right"]) {
    const toggle = screen.getByRole("button", { name: direction });
    await toggle.click();
    const axis = direction === "Top to bottom" ? "top" : "left";
    await expect
      .poll(
        () =>
          ship.element().getBoundingClientRect()[axis] -
          build.element().getBoundingClientRect()[axis],
      )
      .toBeGreaterThan(0);
    await expect.element(toggle).toHaveFocus();
    await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
    await expect.element(ship).toHaveAttribute("aria-pressed", "true");
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(edited);
    const path = crossings()[0]?.getAttribute("d");
    expect(path).toBeTruthy();
    if (axis === "top") expect(path).not.toBe(horizontal);
    else expect(path).toBe(horizontal);
  }

  // Type into the preserved selection. Moving the selected card must not steal editor focus.
  field.focus();
  await userEvent.keyboard(original);
  await expect.element(editor).toHaveValue(markdown);
  await expect.element(wave("Wave 2")).not.toBeInTheDocument();
  await expect.element(editor).toHaveFocus();
  expect(wave("Wave 1").element().closest("section")).toContainElement(ship.element());
  await expect.element(ship).toHaveAttribute("aria-pressed", "true");
  expect(edges()).toHaveLength(2);
  expect(crossings()).toHaveLength(0);

  await screen.getByRole("button", { name: "Left to right" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(ship).toHaveFocus();
  await expect.element(ship).toHaveAttribute("aria-pressed", "false");
});
