import * as NodeFS from "node:fs";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    T3CODE_MOBILE_UPDATES_ENABLED: "1",
    T3CODE_ANDROID_GOOGLE_SERVICES_FILE: "./google-services.json",
    T3CODE_RELAY_URL: "https://relay.example.com",
    EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_example",
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, appleTeamId?: string) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("CANICODE_APPLE_TEAM_ID", appleTeamId);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "dev.canicode.mobile"],
  ["production", "dev.canicode.mobile"],
  ["development", "dev.canicode.mobile.dev"],
  ["preview", "dev.canicode.mobile.nightly"],
])("builds the standalone Canicode app for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.name).toBe("Canicode");
  expect(config.scheme).toBe("canicode");
  expect(config.android?.package).toBe(identifier);
  expect(config.android?.googleServicesFile).toBeUndefined();
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    `$(AppIdentifierPrefix)${identifier}`,
  ]);
  expect(config.ios).not.toHaveProperty("appleTeamId");
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.updates).toEqual({ enabled: false, checkAutomatically: "NEVER" });
  expect(config.extra).toMatchObject({ relay: { url: null } });
  expect(config.extra).not.toHaveProperty("clerk");
  expect(config.extra).not.toHaveProperty("eas");
  const plugins = config.plugins?.map((plugin) => (Array.isArray(plugin) ? plugin[0] : plugin));
  expect(plugins).not.toContain("@clerk/expo");
  expect(plugins).toContain("./plugins/withAndroidNetworkSecurityConfig.cjs");
  for (const asset of [
    config.icon,
    config.android?.adaptiveIcon?.foregroundImage,
    config.android?.adaptiveIcon?.monochromeImage,
  ]) {
    expect(asset).toMatch(/^\.\/assets\/canicode-.*\.png$/);
    expect(NodeFS.existsSync(new URL(asset!, import.meta.url))).toBe(true);
  }
});

it("uses the Canicode signing team when configured", async () => {
  const config = await loadConfig("production", "SIGNTEAM42");
  expect(config.ios?.appleTeamId).toBe("SIGNTEAM42");
});
