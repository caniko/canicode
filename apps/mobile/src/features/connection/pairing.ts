import { readHostedPairingRequest } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";

export class PairingQrPayloadEmptyError extends Schema.TaggedError<PairingQrPayloadEmptyError>()(
  "PairingQrPayloadEmptyError",
  {},
) {
  override get message(): string {
    return m(msg("Scanned QR code did not contain a pairing URL."));
  }
}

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
    const address = /^(?:canicode|t3code):/i.test(trimmed)
      ? extractPairingUrlFromQrPayload(trimmed)
      : trimmed;
    const parsed = new URL(address);
    if (parsed.protocol === "canicode:" || parsed.protocol === "t3code:") {
      return { host: trimmed, code: "" };
    }
    const hostedPairingRequest = readHostedPairingRequest(parsed);
    if (hostedPairingRequest) {
      return {
        host: hostedPairingRequest.host.replace(/\/$/, ""),
        code: hostedPairingRequest.token,
      };
    }

    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    const hashToken = hashParams.get("token");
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

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new PairingQrPayloadEmptyError({});
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol === "canicode:" || url.protocol === "t3code:") {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) {
        return pairingUrl;
      }
      if (url.protocol === "canicode:" && url.hostname === "pair") {
        const [endpoint, ...otherEndpoints] = url.searchParams.getAll("url");
        const [token, ...otherTokens] = url.searchParams.getAll("token");
        if (endpoint && token && otherEndpoints.length === 0 && otherTokens.length === 0) {
          const target = new URL(endpoint);
          if (
            (target.protocol === "http:" || target.protocol === "https:") &&
            !target.username &&
            !target.password &&
            !target.search &&
            !target.hash
          ) {
            target.hash = new URLSearchParams([["token", token]]).toString();
            return target.toString();
          }
        }
      }
    }
  } catch {}

  return trimmed;
}
