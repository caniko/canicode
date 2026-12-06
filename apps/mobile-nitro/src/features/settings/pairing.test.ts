import { describe, expect, it } from "@effect/vitest";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing.ts";

const nativeLink = (url: string, token: string) =>
  `canicode://pair?${new URLSearchParams({ url, token })}`;

describe("Nitro pairing", () => {
  it.each(["canicode", "t3code"])("unwraps %s QR links", (scheme) => {
    const pairingUrl = "https://box.example/pair#token=pairing-token";
    const link = `${scheme}://pair?${new URLSearchParams({ pairingUrl })}`;
    expect(extractPairingUrlFromQrPayload(link)).toBe(pairingUrl);
    expect(parsePairingUrl(link)).toEqual({ host: "https://box.example", code: "pairing-token" });
  });

  it("prefills the endpoint and code from a native Canicode link", () => {
    const link = nativeLink("https://box.example/pair", "pairing-token");
    expect(parsePairingUrl(link)).toEqual({ host: "https://box.example", code: "pairing-token" });
  });

  it("keeps explicit HTTP and round-trips the native IPv6 token", () => {
    const endpoint = "http://[fd42::1]:3773/pair";
    const pairingUrl = extractPairingUrlFromQrPayload(nativeLink(endpoint, "one+time&token"));
    expect(pairingUrl).toBe(`${endpoint}#token=one%2Btime%26token`);
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "one+time&token",
      httpBaseUrl: "http://[fd42::1]:3773/",
      wsBaseUrl: "ws://[fd42::1]:3773/",
    });
  });

  it.each([
    nativeLink("https://box.example", ""),
    nativeLink("box.example", "token"),
    nativeLink("file:///tmp/pair", "token"),
    nativeLink("https://user:pass@box.example", "token"),
    nativeLink("https://box.example/?host=other.example", "token"),
    nativeLink("https://box.example/#fragment", "token"),
    `${nativeLink("https://box.example", "token")}&token=duplicate`,
    `${nativeLink("https://box.example", "token")}&url=https%3A%2F%2Fother.example`,
  ])("does not translate a malformed native pairing link: %s", (link) => {
    expect(extractPairingUrlFromQrPayload(link)).toBe(link);
    expect(parsePairingUrl(link)).toEqual({ host: link, code: "" });
  });

  it.each([
    ["box.example", "https://box.example"],
    ["100.82.53.91:3773", "https://100.82.53.91:3773"],
    ["[fd42::1]:3773", "https://[fd42::1]:3773"],
    ["http://box.example:3773", "http://box.example:3773"],
  ])("builds a pairing URL for %s", (host, address) => {
    expect(buildPairingUrl(host, "")).toBe(address);
    expect(buildPairingUrl(host, "token")).toBe(`${address}/#token=token`);
  });
});
