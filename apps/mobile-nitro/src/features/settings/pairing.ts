import { readHostedPairingRequest } from "@t3tools/shared/remote";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";

export function buildPairingUrl(host: string, code: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  const address = h.includes("://") ? h : `https://${h}`;
  if (!c) return address;
  try {
    const url = new URL(address);
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    url.hash = new URLSearchParams([["token", c]]).toString();
    return url.toString();
  } catch {
    return `${address}#token=${c}`;
  }
}

export function parsePairingUrl(url: string): { host: string; code: string } {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "" };
  try {
    let parsed = new URL(trimmed);
    if (parsed.protocol === "canicode:" || parsed.protocol === "t3code:") {
      const pairingUrl = readMobilePairingUrl(parsed);
      if (!pairingUrl) return { host: trimmed, code: "" };
      parsed = new URL(pairingUrl);
    }
    const hosted = readHostedPairingRequest(parsed);
    if (hosted) return { host: hosted.host.replace(/\/$/, ""), code: hosted.token };
    const hashToken = new URLSearchParams(parsed.hash.slice(1)).get("token");
    const queryToken = parsed.searchParams.get("token");
    const code = hashToken || queryToken || "";
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return { host: parsed.toString().replace(/\/$/, ""), code };
  } catch {
    return { host: trimmed, code: "" };
  }
}

function readMobilePairingUrl(url: URL): string | null {
  const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim();
  if (pairingUrl) return pairingUrl;
  if (url.protocol !== "canicode:" || url.hostname !== "pair") return null;

  const [endpoint, ...otherEndpoints] = url.searchParams.getAll("url");
  const [token, ...otherTokens] = url.searchParams.getAll("token");
  if (!endpoint || !token || otherEndpoints.length || otherTokens.length) return null;

  const target = new URL(endpoint);
  if (
    (target.protocol !== "http:" && target.protocol !== "https:") ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  ) {
    return null;
  }
  target.hash = new URLSearchParams([["token", token]]).toString();
  return target.toString();
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  try {
    const url = new URL(trimmed);
    if (url.protocol === "canicode:" || url.protocol === "t3code:") {
      return readMobilePairingUrl(url) ?? trimmed;
    }
  } catch {}
  return trimmed;
}
