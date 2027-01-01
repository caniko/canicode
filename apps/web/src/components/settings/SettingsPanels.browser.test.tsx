import { DEFAULT_UNIFIED_SETTINGS as defaults } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { RESET_THREAD_DETAILS_ITEMS } from "../chat/threadDetailsItems";
import { ChatSettingsPanel, GeneralSettingsPanel, useSettingsRestore } from "./SettingsPanels";

const retired = {
  effortDisplay: "legacy",
  htmlPreviewWidth: 720,
  showSkillsInSlashMenu: false,
  confirmThreadUnpin: false,
  confirmThreadArchive: false,
};
const settings = {
  ...defaults,
  ...RESET_THREAD_DETAILS_ITEMS,
  ...retired,
  confirmThreadDelete: !defaults.confirmThreadDelete,
  confirmTerminalClose: !defaults.confirmTerminalClose,
  confirmQuit: defaults.confirmQuit === "direct" ? "hold" : "direct",
};
const update = vi.fn();
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: () => settings,
  useUpdateScopedSettings: () => update,
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));
vi.mock(import("../../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock("../../hooks/useHiddenNavigationEntries", () => ({
  useHiddenNavigationEntries: () => [[], vi.fn()],
}));
vi.mock("../../hooks/useTheme", () => ({
  useTheme: () => ({ theme: "system", followSystem: true, themeHalves: null }),
  readThemePreference: () => "system",
  readThemeHalves: () => null,
  readAppearanceModePreference: () => "system",
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: async () => true } }),
}));
vi.mock("./NotificationSettings", () => ({ NotificationSettings: () => null }));
vi.mock("./SidebarNavigationSettings", () => ({ SidebarNavigationSettings: () => null }));

function Restore() {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore();
  return (
    <button onClick={restoreDefaults}>
      {changedSettingLabels.length}: {changedSettingLabels.join(", ")}
    </button>
  );
}

it("counts and resets only active settings even with stale client preferences", async () => {
  update.mockClear();
  await using screen = await render(<Restore />);
  const restore = screen.getByRole("button");
  await expect.element(restore).toBeInTheDocument();
  expect(restore.element().textContent).toBe(
    "3: Terminal close confirmation, Delete confirmation, Quit shortcut",
  );
  await restore.click();
  expect(update).toHaveBeenCalledOnce();
  const patch = update.mock.calls[0]![0];
  expect(patch).toMatchObject({
    confirmThreadDelete: defaults.confirmThreadDelete,
    confirmTerminalClose: defaults.confirmTerminalClose,
    confirmQuit: defaults.confirmQuit,
  });
  for (const key of Object.keys(retired)) expect(patch).not.toHaveProperty(key);
});

it("keeps delete, terminal close and quit controls without unpin or archive", async () => {
  update.mockClear();
  await using screen = await render(<GeneralSettingsPanel />);
  const deletion = screen.getByRole("switch", { name: "Confirm thread deletion" });
  await expect.element(deletion).toBeInTheDocument();
  (deletion.element() as HTMLElement).click();
  expect(update).toHaveBeenLastCalledWith({ confirmThreadDelete: defaults.confirmThreadDelete });
  const terminal = page.getByRole("switch", { name: "Confirm terminal closing" });
  (terminal.element() as HTMLElement).click();
  expect(update).toHaveBeenLastCalledWith({ confirmTerminalClose: defaults.confirmTerminalClose });
  await page.getByRole("combobox", { name: "Quit shortcut behavior" }).click();
  await page.getByRole("option", { name: "Double press" }).click();
  expect(update).toHaveBeenLastCalledWith({ confirmQuit: "double-click" });
  expect(
    page.getByRole("switch", { name: /Confirm thread (unpinning|archiving)/ }).all(),
  ).toHaveLength(0);
});

it("shows the composer without a skills switch or empty Advanced fold", async () => {
  await using screen = await render(<ChatSettingsPanel />);
  await expect
    .element(screen.getByRole("switch", { name: "Rich text composer" }))
    .toBeInTheDocument();
  expect(page.getByRole("switch", { name: "Show skills in slash menu" }).all()).toHaveLength(0);
  expect(page.getByText(/Advanced/).all()).toHaveLength(0);
});
