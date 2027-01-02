import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ACP_REGISTRY_ICON_MAX_LENGTH } from "@t3tools/contracts";
import { ProviderIcon } from "./ProviderIcon";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-svg", () => ({
  Svg: ({ children }: { children?: ReactNode }) => <svg>{children}</svg>,
  Path: ({ d }: { d: string }) => <path d={d} />,
  Defs: ({ children }: { children?: ReactNode }) => <defs>{children}</defs>,
  LinearGradient: ({ children }: { children?: ReactNode }) => (
    <linearGradient>{children}</linearGradient>
  ),
  Stop: () => <stop />,
}));
vi.mock("expo-image", () => ({
  Image: ({ source }: { source: { uri: string } }) => <span data-image-uri={source.uri} />,
}));
vi.mock("./ui/AppText", () => ({ AppText: () => null }));
vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));

it("uses the packaged Oh My Pi icon rather than an external image", () => {
  const icon = renderToStaticMarkup(<ProviderIcon provider="ohmypi" />);
  expect(icon).toContain("<linearGradient>");
  expect(icon).not.toContain("data-image-uri");
});

it("renders bounded inline SVG overlay icons and falls back for invalid sources", () => {
  const inline = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64")}`;
  expect(
    renderToStaticMarkup(
      <ProviderIcon
        provider="acpRegistry"
        iconUrl="https://cdn.agentclientprotocol.com/overlay.svg"
        iconDataUrl={inline}
      />,
    ),
  ).toContain(`data-image-uri="${inline}"`);
  for (const invalid of [
    "https://example.com/icon.svg",
    `data:text/html;base64,PHN2Zy8+`,
    `data:image/svg+xml;base64,${"a".repeat(ACP_REGISTRY_ICON_MAX_LENGTH)}`,
  ]) {
    const icon = renderToStaticMarkup(
      <ProviderIcon provider="acpRegistry" iconDataUrl={invalid} />,
    );
    expect(icon).toContain("<svg>");
    expect(icon).not.toContain("data-image-uri");
  }
});
