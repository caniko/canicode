import { expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { AcpRegistryAgentIcon } from "./AcpRegistryIcon";

const svgPrefix = "data:image/svg+xml;base64,";

it("displays an inline registry SVG as an image, not injectable SVG markup", async () => {
  const icon = `${svgPrefix}${btoa('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect id="overlay-art" width="1" height="1" fill="red"/></svg>')}`;
  const [entry] = deriveProviderInstanceEntries([
    ServerProvider.make({
      instanceId: ProviderInstanceId.make("overlay"),
      driver: ProviderDriverKind.make("acpRegistry"),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      checkedAt: "2026-01-01T00:00:00.000Z",
      auth: { status: "authenticated" },
      models: [],
      slashCommands: [],
      skills: [],
      iconDataUrl: icon,
    }),
  ]);
  await using screen = await render(
    <AcpRegistryAgentIcon icon={entry?.acpRegistryIconUrl ?? null} />,
  );
  await expect.poll(() => screen.container.querySelector("img")?.naturalWidth).toBe(1);
  expect(screen.container.querySelector("img")?.getAttribute("src")).toBe(icon);
  expect(screen.container.querySelector("#overlay-art")).toBeNull();
});

it.each(["data:text/html;base64,PHNjcmlwdD4=", `${svgPrefix}${"AAAA".repeat(174_763)}`])(
  "keeps the fallback for a disallowed overlay image %#",
  async (icon) => {
    await using screen = await render(<AcpRegistryAgentIcon icon={icon} />);
    expect(screen.container.querySelector('[data-slot="acp-icon-fallback"]')).toBeVisible();
    expect(screen.container.querySelector('img[src^="data:"]')).toBeNull();
  },
);
