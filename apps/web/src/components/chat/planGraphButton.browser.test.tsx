import "~/index.css";
import { createMemoryHistory, type RouterHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { composerTargetKey, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import fixture from "../executionPlan/ExecutionPlan.e2e.browser.test.tsx?raw";
import { consumePlanImport } from "../executionPlan/planImport";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  holdComposerSend,
} from "./preparingComposerImages";

// The verbatim 26-thread fixture lives in the E2E suite. Read it without registering its tests.
const golden = fixture.split("const golden = `")[1]!.split("`;\n")[0]!.replaceAll("\\`", "`");
const label = "Preview multi-thread plan";
const preview = page.getByRole("button", { name: label, exact: true });
const editor = page.getByTestId("composer-editor");
const scope = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const guards = vi.hoisted(() => ({ busy: false, transcribing: false }));
vi.mock(import("./useLocalDispatchState"), async (original) => {
  const { useLocalDispatchState } = await original();
  return {
    useLocalDispatchState: (input) => {
      const dispatch = useLocalDispatchState(input);
      return { ...dispatch, isSendBusy: guards.busy || dispatch.isSendBusy };
    },
  };
});
vi.mock(import("~/speech/useEnvironmentSpeechInput"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentSpeechInput: (input) => {
      const speech = actual.useEnvironmentSpeechInput(input);
      return guards.transcribing
        ? { ...speech, state: { ...speech.state, phase: "transcribing" }, blocksSubmission: true }
        : speech;
    },
  };
});

async function openDraft(guard?: "busy" | "transcribing") {
  await using stack = new AsyncDisposableStack();
  guards.busy = guard === "busy";
  guards.transcribing = guard === "transcribing";
  stack.use(installFakeEnvironment([]));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const id = DraftId.make(randomUUID());
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scope, id, { threadId: ThreadId.make(randomUUID()) });
  if (guard) store.setPrompt(id, "## Section A");
  const history = createMemoryHistory({ initialEntries: [`/draft/${id}`] });
  const router = getRouter(history);
  await router.load();
  const urls: string[] = [];
  stack.defer(history.subscribe(({ location }) => urls.push(location.href)));
  stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot supplies the production route tree.
      router: false,
    }),
  );
  await expect.element(editor).toBeVisible();
  await expect.element(preview).toBeVisible();
  const resources = stack.move();
  return { id, history, urls, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

async function paste(text: string, inline: boolean) {
  await editor.click();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  await act(() => {
    if (inline) {
      editor.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    }
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
  });
}

async function attach(file: File) {
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  )!;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  await act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  await expect.element(preview).toBeEnabled();
}

async function expectImport(app: { history: RouterHistory; urls: string[] }, source: string) {
  await preview.click();
  await expect.element(page.getByRole("textbox", { name: "Plan Markdown" })).toHaveValue(source);
  await expect.element(page.getByText(/Local preview only/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Prepare plan" })).toBeDisabled();
  expect(page.getByRole("button", { name: /execute plan|start run|run plan/i }).query()).toBeNull();
  const route = `/execution-plans?env=${ENVIRONMENT_ID}&project=${PROJECT_ID}`;
  await vi.waitFor(() => expect(app.history.location.href).toBe(route));
  const token = new URL(app.urls[0]!, location.origin).searchParams.get("importToken")!;
  expect(token).toMatch(/^[0-9-]+$/);
  expect(app.urls).toEqual([`${route}&importToken=${token}`, route]);
  expect(consumePlanImport(token, scope)).toBeNull();
}

it.each([390, 1440])("shows the disabled preview tooltip at %ipx", async (width) => {
  await page.viewport(width, 844);
  await using _app = await openDraft();
  await editor.click();
  await expect.element(preview).toBeDisabled();
  const trigger = page.getByRole("group", { name: label });
  expect(trigger.element()).toHaveAttribute("tabindex", "0");
  await trigger.hover();
  await expect.element(page.getByText(label, { exact: true })).toBeVisible();
  const button = preview.element();
  const footer = button.closest("[data-chat-composer-footer]")!;
  const submit = footer.querySelector('button[type="submit"]')!;
  expect(footer.scrollWidth).toBeLessThanOrEqual(footer.clientWidth);
  expect(button.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
  expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
    submit.getBoundingClientRect().left,
  );
  expect(submit.getBoundingClientRect().right).toBeLessThanOrEqual(width);
});

it.each([false, true])("imports the full 26-thread paste (Ctrl+Shift+V: %s)", async (inline) => {
  await using app = await openDraft();
  expect(golden).toHaveLength(84_594);
  await paste(golden, inline);
  await expect.element(preview).toBeEnabled();
  const draft = useComposerDraftStore.getState().getComposerDraft(app.id)!;
  expect(draft.files).toHaveLength(inline ? 0 : 1);
  if (!inline) expect(draft.files[0]?.source?._tag).toBe("pasted-text");
  await expectImport(app, golden);
});

it.each(["plan.md", "plan.txt"])("imports a selected %s without its chip", async (name) => {
  await using app = await openDraft();
  const source = name === "plan.txt" ? "é".repeat(262_144) : "## Section A\nRésumé\n";
  await attach(new File([source], name, { type: "text/plain" }));
  await expectImport(app, source);
});

it.each([
  ["The plan exceeds 512 KiB. Shorten it and try again.", "é".repeat(262_144) + "x"],
  ["Could not read the file as UTF-8.", new Uint8Array([0xc3, 0x28])],
] as const)("rejects an unreadable plan without navigating: %s", async (message, bytes) => {
  await using app = await openDraft();
  await attach(new File([bytes], "plan.txt", { type: "text/plain" }));
  await preview.click();
  await expect.element(page.getByText(message, { exact: true })).toBeVisible();
  expect(app.urls).toEqual([]);
});

it.each(["busy", "transcribing"] as const)("blocks preview while %s", async (guard) => {
  await using app = await openDraft(guard);
  await expect.element(editor).toHaveTextContent("Section A");
  await expect.element(preview).toBeDisabled();
  expect(app.urls).toEqual([]);
});

it("disables preview until the user cancels a held send", async () => {
  await using app = await openDraft();
  const plan = new File(["## Section A"], "plan.md", { type: "text/plain" });
  await attach(plan);
  const bytes = await plan.arrayBuffer();
  const read = Promise.withResolvers<ArrayBuffer>();
  using pending = vi.spyOn(plan, "arrayBuffer").mockReturnValue(read.promise);
  await preview.click();
  expect(pending).toHaveBeenCalledOnce();
  const key = composerTargetKey(app.id);
  using _cleanup = { [Symbol.dispose]: () => cancelPreparingComposerImages(key) };
  await act(() => {
    const file = new File(["image"], "shot.png", { type: "image/png" });
    addPreparingComposerImages(key, [{ id: "shot", file, name: file.name, hidden: true }]);
    void holdComposerSend(app.id);
  });
  await expect.element(preview).toBeDisabled();
  await act(() => read.resolve(bytes));
  expect(app.urls).toEqual([]);
  await editor.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(preview).toBeEnabled();
  expect(app.urls).toEqual([]);
});
