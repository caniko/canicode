import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

describe("buildPairingUrl", () => {
  it("uses HTTPS for a schemeless WireGuard IP address", () => {
    expect(buildPairingUrl("100.82.53.91:3773", "pairing-token")).toBe(
      "https://100.82.53.91:3773/#token=pairing-token",
    );
    expect(buildPairingUrl("http://canicode.wg:3773", "pairing-token")).toBe(
      "http://canicode.wg:3773/#token=pairing-token",
    );
    expect(buildPairingUrl("100.82.53.91:3773", "")).toBe("https://100.82.53.91:3773");
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("pairs with the address's own origin when the address carries a query", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it.each(["canicode", "t3code"])("unwraps %s QR links", (scheme) => {
    const pairingUrl = "https://remote.example.com/pair#token=pairing-token";
    const link = `${scheme}://pair?${new URLSearchParams({ pairingUrl })}`;
    expect(extractPairingUrlFromQrPayload(link)).toBe(pairingUrl);
    expect(parsePairingUrl(link)).toEqual({
      host: "https://remote.example.com",
      code: "pairing-token",
    });
  });

  it("extracts the native WireGuard endpoint and preserves the token as a fragment", () => {
    const endpoint = "http://[fd42::1]:3773/pair";
    const token = "one+time&token";
    const payload = `canicode://pair?${new URLSearchParams({ url: endpoint, token })}`;
    const pairingUrl = extractPairingUrlFromQrPayload(payload);
    expect(pairingUrl).toBe(`${endpoint}#token=one%2Btime%26token`);
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      httpBaseUrl: "http://[fd42::1]:3773/",
      wsBaseUrl: "ws://[fd42::1]:3773/",
      credential: token,
    });
  });

  it.each([
    "canicode://pair?url=https%3A%2F%2Fexample.com",
    "canicode://pair?url=file%3A%2F%2F%2Ftmp%2Fpair&token=token",
    "canicode://pair?url=https%3A%2F%2Fexample.com&token=first&token=second",
  ])("does not translate malformed native pairing links: %s", (payload) => {
    expect(extractPairingUrlFromQrPayload(payload)).toBe(payload);
    expect(parsePairingUrl(payload)).toEqual({ host: payload, code: "" });
  });
});

describe("parsePairingUrl", () => {
  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });
});
