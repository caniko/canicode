import { describe, expect, it } from "vite-plus/test";
import { resolveChannelIdentity } from "./channelIdentity.ts";
import { applyProductEnvironment, isProductRuntimeComplete } from "./productIdentity.ts";

describe("Canicode installation identity", () => {
  it.each([
    ["1.2.3", "stable", ".canicode-v2"],
    ["1.2.3-nightly.20261001", "nightly", ".canicode-v2-nightly"],
    ["1.2.3-preview.5", "preview", ".canicode-v2-preview"],
    ["1.2.3-pr.5", "preview", ".canicode-v2-preview"],
  ])("isolates release %s in its channel", (version, channel, homeDirectory) => {
    const identity = resolveChannelIdentity(version);
    expect(identity).toMatchObject({ channel, homeDirectory, serviceName: homeDirectory.slice(1) });
    expect(identity.serviceLabel).toBe(
      channel === "stable" ? "com.canicode.v2.service" : `com.canicode.v2.${channel}.service`,
    );
  });

  it("discard inherited legacy variables and never synthesize an upstream home", () => {
    const env = {
      T3CODE_HOME: "/upstream",
      T3CODE_MODE: "desktop",
      t3code_host: "0.0.0.0",
      T3CODE_PORT: "8982",
      CANICODE_HOME: "/owned",
      CANICODE_PORT: "8983",
      PATH: "/usr/bin",
    };
    applyProductEnvironment(env);
    expect(env).toEqual({
      CANICODE_HOME: "/owned",
      CANICODE_PORT: "8983",
      T3CODE_PORT: "8983",
      PATH: "/usr/bin",
    });
    applyProductEnvironment(env);
    expect(env).not.toHaveProperty("T3CODE_HOME");
    expect(env.T3CODE_PORT).toBe("8983");
  });

  it("requires both the exact version and product identity to adopt a runtime", () => {
    expect(isProductRuntimeComplete("1.2.3\n", "1.2.3", "canicode\n")).toBe(true);
    expect(isProductRuntimeComplete("1.2.2\n", "1.2.3", "canicode\n")).toBe(false);
    expect(isProductRuntimeComplete("1.2.3\n", "1.2.3", "t3code\n")).toBe(false);
  });
});
