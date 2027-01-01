import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { buildConnectCliClerkAuthorizeUrl } from "./connectCliAuth";
import * as publicConfig from "./publicConfig";

const TEST_PUBLISHABLE_KEY = `pk_test_${btoa("witty-mole-42.clerk.accounts.dev$")}`;
const request = { state: "state-1", challenge: "challenge-1", loopbackPort: 34338 };

describe("connectCliAuth", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("does not enable cloud login from legacy build variables", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", TEST_PUBLISHABLE_KEY);
    vi.stubEnv("VITE_CLERK_CLI_OAUTH_CLIENT_ID", "oauthapp_123");
    expect(buildConnectCliClerkAuthorizeUrl(request)).toBeNull();
  });

  it("builds a PKCE authorize URL that redirects to the CLI's loopback listener", () => {
    const config = publicConfig.resolveCloudPublicConfig();
    vi.spyOn(publicConfig, "resolveCloudPublicConfig").mockReturnValue({
      ...config,
      clerkPublishableKey: TEST_PUBLISHABLE_KEY,
    });
    vi.stubEnv("VITE_CLERK_CLI_OAUTH_CLIENT_ID", "oauthapp_123");
    const authorizeUrl = buildConnectCliClerkAuthorizeUrl(request);
    expect(authorizeUrl).not.toBeNull();

    const url = new URL(authorizeUrl!);
    expect(url.hostname).toBe("witty-mole-42.clerk.accounts.dev");
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:34338/callback");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});
