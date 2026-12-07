// @effect-diagnostics nodeBuiltinImport:off
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { CanicodeNativeClient } from "./CanicodeNativeClient.ts";
import { canonicalizeIpLiteral, canonicalLoopbackIp, parsePeerUrl } from "./PeerAddress.ts";

export { isCanonicalLoopbackHost } from "./PeerAddress.ts";

export interface VerifiedPeerRoute {
  readonly url: string;
  readonly wgInterface?: string;
}

function pin(url: URL, ip: string): string {
  url.hostname = NodeNet.isIP(ip) === 6 ? `[${ip}]` : ip;
  return url.origin;
}

export class WgRouteRejected extends Schema.TaggedError<WgRouteRejected>()("WgRouteRejected", {
  origin: Schema.NullOr(Schema.String),
}) {
  override get message(): string {
    if (this.origin === null) return "That address is not a valid http or https peer address.";
    return `${this.origin} is plain http and its WireGuard route could not be verified. Use HTTPS or configure an active WireGuard route with CANICODE_WG_INTERFACE and CANICODE_WG_CIDRS.`;
  }
}

export const verifyOrigin = Effect.fn("WgRouteGuard.verifyOrigin")(function* (
  input: string,
): Effect.fn.Return<VerifiedPeerRoute, WgRouteRejected> {
  const url = parsePeerUrl(input);
  if (!url) return yield* new WgRouteRejected({ origin: null });
  if (url.protocol === "https:") return { url: url.origin };

  const loopback = canonicalLoopbackIp(url.hostname);
  if (loopback) return { url: pin(url, loopback) };

  const rejected = new WgRouteRejected({ origin: url.origin });
  const client = Option.getOrUndefined(yield* Effect.serviceOption(CanicodeNativeClient));
  if (!client) return yield* rejected;
  const verified = yield* client.verifyPeerUrl({ url: url.origin }).pipe(Effect.result);
  if (Result.isFailure(verified)) return yield* rejected;
  const route = verified.success;
  // A CIDR-only result does not prove that the kernel will route credentials through WireGuard.
  if (!route.allowed || route.transport !== "wireguard" || !route.interface) return yield* rejected;
  const ip = canonicalizeIpLiteral(route.resolvedIp ?? url.hostname);
  if (!ip || canonicalLoopbackIp(ip)) return yield* rejected;

  return { url: pin(url, ip), wgInterface: route.interface };
});
