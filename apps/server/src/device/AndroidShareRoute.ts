import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NodeNet from "node:net";

import { AndroidShareIsoDateTime } from "../../../../packages/contracts/src/androidShare.ts";
import { SessionStore } from "../auth/SessionStore.ts";
import { authenticateMediaRequest } from "../auth/http.ts";
import { AndroidShare } from "./AndroidShare.ts";

const path = "/api/android-share";
const isGrantExpiry = Schema.is(AndroidShareIsoDateTime);

// Node can expose IPv4 peers on dual-stack listeners as IPv4-mapped IPv6.
const matchesAddress = (actual: string | undefined, expected: string) =>
  actual === expected || (!expected.includes(":") && actual === `::ffff:${expected}`);

// Media authentication accepts browser cookies too, and deliberately omits the ticket's
// client metadata and the session's DPoP binding. Require the exact signed media ticket
// and recover both from the store, never from this request's user agent or other headers.
const authenticate = Effect.fnUntraced(function* (token: string) {
  const session = yield* authenticateMediaRequest(AuthOrchestrationOperateScope);
  if (session.method !== "dpop-access-token" || !session.expiresAt) return null;
  const sessions = yield* SessionStore;
  const ticket = yield* sessions.verifyWebSocketToken(token);
  if (
    ticket.audience !== "media" ||
    ticket.sessionId !== session.sessionId ||
    ticket.method !== session.method ||
    !ticket.scopes.includes(AuthOrchestrationOperateScope) ||
    ticket.client.deviceType !== "mobile" ||
    ticket.client.os?.toLowerCase() !== "android" ||
    !ticket.expiresAt
  ) {
    return null;
  }
  const key = yield* sessions.proofKeyThumbprintOf(session.sessionId);
  if (
    Option.isNone(key) ||
    !key.value.trim() ||
    (ticket.proofKeyThumbprint !== undefined && ticket.proofKeyThumbprint !== key.value) ||
    (session.proofKeyThumbprint !== undefined && session.proofKeyThumbprint !== key.value)
  ) {
    return null;
  }
  return {
    sessionId: session.sessionId,
    proofKeyThumbprint: key.value,
    expiresAtMs: Math.min(session.expiresAt.epochMilliseconds, ticket.expiresAt.epochMilliseconds),
    invalidated: Effect.suspend(() =>
      sessions.awaitInvalidation(session.sessionId, key.value),
    ).pipe(Effect.ignore),
  };
});

export const handler = Effect.gen(function* () {
  const share = yield* AndroidShare;
  const policy = share.policy;
  if (!policy) return HttpServerResponse.empty({ status: 404 });
  const request = yield* HttpServerRequest.HttpServerRequest;
  const source = NodeHttpServerRequest.toIncomingMessage(request);
  if (
    !source ||
    !(source.socket instanceof NodeNet.Socket) ||
    !("headersDistinct" in source) ||
    request.method !== "GET" ||
    source.method !== "GET"
  ) {
    return HttpServerResponse.empty({ status: 400 });
  }
  // headersDistinct retains duplicate Host fields which Node's normal headers can discard.
  const headers = source.headersDistinct;
  const single = (name: string) => (headers[name]?.length === 1 ? headers[name][0] : undefined);
  const authority = new URL(policy.origin).host;
  if (
    !matchesAddress(source.socket.remoteAddress, policy.proxyAddress) ||
    !matchesAddress(source.socket.localAddress, policy.serverAddress) ||
    single("host") !== authority ||
    (headers[":authority"] && single(":authority") !== authority) ||
    (headers.origin && single("origin") !== policy.origin) ||
    single("x-canicode-share-peer") !== policy.phoneAddress
  ) {
    return HttpServerResponse.empty({ status: 403 });
  }
  // Inspect the unnormalized request target; URL resolution would erase dot segments.
  if (
    single("upgrade")?.toLowerCase() !== "websocket" ||
    !single("connection")
      ?.split(",")
      .some((token) => token.trim().toLowerCase() === "upgrade") ||
    source.url !== request.url ||
    !source.url?.startsWith(`${path}?`)
  ) {
    return HttpServerResponse.empty({ status: 400 });
  }
  const token = /^wsTicket=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
    source.url.slice(path.length + 1),
  )?.[1];
  if (!token) return HttpServerResponse.empty({ status: 401 });
  // Native sends its fixed local grant deadline, not a duration to restart on reconnect.
  const grant = single("x-canicode-share-grant-expires-at");
  const grantDeadline = isGrantExpiry(grant) ? Date.parse(grant) : 0;
  if (grantDeadline <= (yield* Clock.currentTimeMillis)) {
    return HttpServerResponse.empty({ status: 403 });
  }
  if (yield* share.disabledReason) return HttpServerResponse.empty({ status: 403 });
  const auth = yield* authenticate(token).pipe(Effect.orElseSucceed(() => null));
  if (!auth) return HttpServerResponse.empty({ status: 401 });
  const result = yield* share
    .serve({
      ...auth,
      expiresAtMs: Math.min(grantDeadline, auth.expiresAtMs),
      connection: source.socket,
      upgrade: request.upgrade,
    })
    .pipe(Effect.orElseSucceed(() => "failed" as const));
  switch (result) {
    case "closed":
      return HttpServerResponse.empty();
    case "disabled":
      return HttpServerResponse.empty({ status: 403 });
    case "expired":
      return HttpServerResponse.empty({ status: 401 });
    case "busy":
      return HttpServerResponse.empty({ status: 409 });
    case "failed":
      return HttpServerResponse.empty({ status: 503 });
  }
});

export const AndroidShareRoute = HttpRouter.add("GET", path, handler);
