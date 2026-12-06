import type { OmpLoginProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { serviceLoginAccounts } from "./ompLoginAccounts.ts";

describe("serviceLoginAccounts", () => {
  it("deduplicates credentials shared by sign-in methods and keeps the sign-out owner", () => {
    const shared = { credentialId: 1, type: "oauth", active: true };
    const deviceOnly = { credentialId: 2, type: "oauth", active: false };
    const ways: readonly OmpLoginProvider[] = [
      { providerId: "browser", name: "Browser", authenticated: true, accounts: [shared] },
      {
        providerId: "device",
        name: "Device code",
        authenticated: true,
        accounts: [shared, deviceOnly],
      },
    ];
    expect(serviceLoginAccounts(ways)).toEqual([
      { ...shared, providerId: "browser" },
      { ...deviceOnly, providerId: "device" },
    ]);
  });
});
