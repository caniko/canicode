import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type * as GT from "gt-react";
import type { PropsWithChildren } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { AppearanceSettingsPanel } from "./AppearanceSettingsPanel";

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof GT>();
  return {
    ...gt,
    T: ({ children }: PropsWithChildren) => children,
    useMessages: () => gt.mFallback,
    useGT:
      () =>
      (strings: TemplateStringsArray | { context: string }, ...values: unknown[]) =>
        "raw" in strings ? String.raw(strings, ...values) : String.raw,
  };
});
vi.mock("./useScopedSettings", () => ({
  useScopedSettings: () => ({ ...DEFAULT_UNIFIED_SETTINGS, chatWidth: "wide" }),
  useUpdateScopedSettings: () => vi.fn(),
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));
vi.mock("../../hooks/useTheme", () => ({ useTheme: () => ({}) }));
vi.mock("../../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("./ThemeSettings", () => ({ ThemeLibrary: () => null }));
vi.mock("./TypographySettings", () => ({ TypographySection: () => null }));

it("renders chat width and neighboring controls without the retired selectors", () => {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/settings/appearance#panel-animations"] }),
  });
  const html = renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <AppearanceSettingsPanel />
    </RouterContextProvider>,
  );

  expect(html).toContain('aria-label="Chat width"');
  expect(html).toContain('aria-label="Reset chat width to default"');
  expect(html).toContain('aria-label="Render math"');
  expect(html).toContain('aria-label="Full transcript"');
  expect(html).toContain('aria-label="Panel animation duration"');
  expect(html).not.toMatch(/effort display|html preview width|effort-display|html-preview-width/i);
});
