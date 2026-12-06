import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
  resolveRelayTracingConfig,
} from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(["https://example.com", "http://localhost:3773", "file:///app/index.html"])(
  "does not read build-time cloud credentials or endpoints on %s",
  (origin) => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", { location: new URL(origin), desktopBridge: {} });

    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig()).toMatchObject({
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: null,
    });
    expect(resolveRelayTracingConfig()).toBeNull();
  },
);
