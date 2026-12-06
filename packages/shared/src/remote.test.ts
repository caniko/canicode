import { describe, expect, it } from "vite-plus/test";

import { buildPairingAppLink, readPairingAppLink, resolveRemotePairingTarget } from "./remote.ts";

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("round-trips an IPv6 WireGuard pairing URL without embedding its token in the endpoint", () => {
    const pairingUrl = "http://[fd00::7]:3773/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink).toBe(
      "canicode://pair?url=http%3A%2F%2F%5Bfd00%3A%3A7%5D%3A3773%2Fpair&token=ABC123",
    );
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("canicode:", "canicode-dev:"))).toBe(pairingUrl);
  });

  it.each(["t3code", "t3code-beta"])(
    "accepts legacy %s links including hosted pairing parameters",
    (scheme) => {
      const pairingUrl = "https://app.t3.codes/pair?host=https%3A%2F%2Fwg.example.com#token=ABC123";
      expect(
        readPairingAppLink(`${scheme}://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
      ).toBe(pairingUrl);
      const branded = readPairingAppLink(buildPairingAppLink(pairingUrl));
      expect(branded).toBe("https://wg.example.com/pair#token=ABC123");
    },
  );

  it.each([
    ["https://wg.example.com", "https://wg.example.com/pair#token=a%2Bb%26c"],
    ["https://wg.example.com/custom/pair", "https://wg.example.com/custom/pair#token=a%2Bb%26c"],
  ])("converts the branded endpoint %s to a token-fragment URL", (endpoint, expected) => {
    const link = `canicode://pair?${new URLSearchParams({ url: endpoint, token: "a+b&c" })}`;
    expect(readPairingAppLink(link)).toBe(expected);
  });

  it.each([
    "t3code://pair",
    "canicode://pair?url=https%3A%2F%2Fwg.example.com",
    "canicode://pair?url=https%3A%2F%2Fwg.example.com&token=A&token=B",
    "canicode://pair?url=https%3A%2F%2Fwg.example.com%2F%3Ftoken%3DA&token=B",
    "canicode://pair?url=file%3A%2F%2F%2Fetc%2Fhosts&token=A",
    "canicode://pair/other?url=https%3A%2F%2Fwg.example.com&token=A",
    "t3code://threads?pairingUrl=https%3A%2F%2Fwg.example.com",
    "https://pair?pairingUrl=https%3A%2F%2Fwg.example.com",
  ])("rejects malformed or unrelated app links: %s", (link) => {
    expect(readPairingAppLink(link)).toBeNull();
  });
});
