import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  ACP_REGISTRY_ICON_MAX_LENGTH,
  AcpRegistryManagedBinaryUninstallInput,
  AcpRegistryManagedBinaryUninstallResult,
  AcpRegistryProbeResult,
  AcpRegistrySearchAgent,
  normalizeAcpRegistryIconDataUrl,
  officialAcpRegistryIconUrlForAgentId,
  resolveOfficialAcpRegistryIconUrl,
} from "./acpRegistry.ts";
import { ServerProvider } from "./server.ts";

const decodeUninstallInput = Schema.decodeUnknownSync(AcpRegistryManagedBinaryUninstallInput);
const decodeUninstallResult = Schema.decodeUnknownSync(AcpRegistryManagedBinaryUninstallResult);

describe("ACP Registry contracts", () => {
  it("accepts only official Registry icon URLs and safe agent IDs", () => {
    expect(officialAcpRegistryIconUrlForAgentId("antigravity-acp")).toBe(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/antigravity-acp.svg",
    );
    expect(officialAcpRegistryIconUrlForAgentId("../antigravity-acp")).toBeNull();
    expect(
      resolveOfficialAcpRegistryIconUrl(
        "https://cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg",
      ),
    ).toBe("https://cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg");
    expect(
      resolveOfficialAcpRegistryIconUrl(
        "https://cdn.agentclientprotocol.com.evil/registry/v1/latest/pi-acp.svg",
      ),
    ).toBeNull();
    expect(
      resolveOfficialAcpRegistryIconUrl(
        "https://user@cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg",
      ),
    ).toBeNull();
    const inline = "data:image/svg+xml;base64,PHN2Zy8+";
    expect(resolveOfficialAcpRegistryIconUrl(inline)).toBeNull();
    expect(normalizeAcpRegistryIconDataUrl(inline)).toBe(inline);
    const longPath = `/custom/${"a".repeat(2_048)}.svg?theme=dark#icon`;
    expect(
      resolveOfficialAcpRegistryIconUrl(`HTTPS://CDN.AGENTCLIENTPROTOCOL.COM:443${longPath}`),
    ).toBe(`https://cdn.agentclientprotocol.com${longPath}`);
  });

  it("keeps oversized overlay artwork off the legacy icon fields", () => {
    const inline = `data:image/svg+xml;base64,${"AAAA".repeat(513)}`;
    const remote = `https://example.com/${"a".repeat(2_048 - "https://example.com/".length)}`;
    for (const schema of [
      AcpRegistrySearchAgent.mapFields(Struct.pick(["icon", "iconDataUrl"])),
      AcpRegistryProbeResult.mapFields(Struct.pick(["icon", "iconDataUrl"])),
    ]) {
      const decode = Schema.decodeUnknownSync(schema);
      expect(decode({ icon: remote })).toEqual({ icon: remote });
      expect(decode({ icon: null, iconDataUrl: inline })).toEqual({
        icon: null,
        iconDataUrl: inline,
      });
      expect(() => decode({ icon: inline })).toThrow();
    }

    const decodeProvider = Schema.decodeUnknownSync(
      ServerProvider.mapFields(Struct.pick(["iconUrl", "iconDataUrl"])),
    );
    expect(decodeProvider({ iconUrl: remote })).toEqual({ iconUrl: remote });
    expect(decodeProvider({ iconDataUrl: inline })).toEqual({ iconDataUrl: inline });
    expect(decodeProvider({ iconDataUrl: null })).toEqual({ iconDataUrl: null });
    expect(() => decodeProvider({ iconUrl: null })).toThrow();
    expect(() => decodeProvider({ iconUrl: inline })).toThrow();
    expect(() => decodeProvider({ iconDataUrl: "data:text/html;base64,AAAA" })).toThrow();
    expect(() =>
      decodeProvider({ iconDataUrl: `${inline}${"A".repeat(ACP_REGISTRY_ICON_MAX_LENGTH)}` }),
    ).toThrow();
  });

  it("decodes managed binary uninstall payloads and rejects unsafe agent IDs", () => {
    expect(decodeUninstallInput({ agentId: "  example-agent  " })).toEqual({
      agentId: "example-agent",
    });
    expect(decodeUninstallResult({ agentId: "example-agent", removed: false })).toEqual({
      agentId: "example-agent",
      removed: false,
    });
    expect(() => decodeUninstallInput({ agentId: "../example-agent" })).toThrow();
  });
});
