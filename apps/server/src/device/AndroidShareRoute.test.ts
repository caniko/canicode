import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { describe, expect, it, vi } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthSessionId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpServer, HttpServerRequest } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as NodeNet from "node:net";

import { EnvironmentAuth, ServerAuthInvalidCredentialError } from "../auth/EnvironmentAuth.ts";
import {
  SessionStore,
  WebSocketTokenExpiredError,
  type VerifiedWebSocketTicket,
} from "../auth/SessionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AndroidShare, make } from "./AndroidShare.ts";
import { handler } from "./AndroidShareRoute.ts";
import type {
  AndroidShareCloseReason,
  AndroidShareTransportSession,
} from "./androidShareContracts.ts";

const policy = {
  peerId: "phone",
  phoneAddress: "10.20.1.3",
  proxyAddress: "10.20.1.1",
  serverAddress: "10.20.1.2",
  origin: "https://phone.example:8443",
  projectRoot: "/private/project",
  projectLabel: "Workspace",
  model: "Phone",
};
const target = "/api/android-share?wsTicket=signed.ticket";
const grantHeader = "x-canicode-share-grant-expires-at";

const setup = Effect.fnUntraced(function* () {
  const attached = yield* Deferred.make<AndroidShareTransportSession>();
  const detached = yield* Deferred.make<AndroidShareCloseReason>();
  const invalidation = yield* Deferred.make<void>();
  const share = yield* make({
    environment: { CANICODE_ANDROID_SHARE_POLICY: JSON.stringify(policy) },
    checkPlatformTools: Effect.succeed(true),
    host: {
      attachTransportSession: (_, session) =>
        Deferred.succeed(attached, session).pipe(Effect.asVoid),
      detachTransportSession: (_, reason) => Deferred.succeed(detached, reason).pipe(Effect.asVoid),
    },
  }).pipe(
    Effect.provide(
      ServerSettingsService.layerTest({ enableAgentDeviceAccess: true, enableDeviceSupport: true }),
    ),
  );
  const now = yield* Clock.currentTimeMillis;
  const ticket: VerifiedWebSocketTicket = {
    token: "signed.ticket",
    audience: "media",
    client: { deviceType: "mobile", os: "Android" },
    subject: "mobile",
    sessionId: AuthSessionId.make("phone-session"),
    expiresAt: DateTime.makeUnsafe(now + 600000),
    scopes: [AuthOrchestrationOperateScope],
    method: "dpop-access-token",
  };
  const credentials = { ticket, key: Option.some("session-key"), accepted: true, expired: false };
  const authenticate = vi.fn(() =>
    Effect.suspend(() =>
      credentials.accepted
        ? Effect.succeed(credentials.ticket)
        : Effect.fail(new ServerAuthInvalidCredentialError({})),
    ),
  );
  const awaitInvalidation = vi.fn(() => Deferred.await(invalidation));
  const addresses = { remoteAddress: policy.proxyAddress, localAddress: policy.serverAddress };
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  // Only the two kernel addresses are simulated. Exercise Node's actual raw headers,
  // upgrade parser, WebSocket reader/writer, and a real ephemeral loopback TCP endpoint.
  const serveRequest = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const source = NodeHttpServerRequest.toIncomingMessage(request);
    Object.defineProperties(source.socket, {
      remoteAddress: { value: addresses.remoteAddress },
      localAddress: { value: addresses.localAddress },
    });
    return yield* handler;
  });
  yield* server.serve(
    serveRequest.pipe(
      Effect.interruptible,
      Effect.provideService(AndroidShare, share),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(EnvironmentAuth, { authenticateWebSocketUpgrade: authenticate }),
          Layer.mock(SessionStore, {
            cookieName: "session",
            legacyCookieName: undefined,
            verifyWebSocketToken: (token) => {
              expect(token).toBe(ticket.token);
              if (credentials.expired) {
                return Effect.fail(
                  new WebSocketTokenExpiredError({
                    sessionId: ticket.sessionId,
                    expiresAt: DateTime.makeUnsafe(now - 1000),
                    observedAt: DateTime.makeUnsafe(now),
                  }),
                );
              }
              return Effect.succeed(credentials.ticket);
            },
            proofKeyThumbprintOf: () => Effect.succeed(credentials.key),
            awaitInvalidation,
          }),
        ),
      ),
    ),
  );
  const address = server.address;
  if (!("port" in address)) throw new Error("Missing test port");
  const headers = {
    host: new URL(policy.origin).host,
    "x-canicode-share-peer": policy.phoneAddress,
    [grantHeader]: DateTime.formatIso(DateTime.makeUnsafe(now + 1200000)),
  };
  const attempt = (overrides: Record<string, string | string[]> = {}, path = target) =>
    Effect.callback<number, Error>((resume) => {
      const requestHeaders = {
        ...headers,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        ...overrides,
      };
      const fields = Object.entries(requestHeaders).flatMap(([name, value]) =>
        [value].flat().map((entry) => `${name}: ${entry}`),
      );
      const socket = NodeNet.createConnection({ host: "127.0.0.1", port: address.port });
      socket.write(`GET ${path} HTTP/1.1\r\n${fields.join("\r\n")}\r\n\r\n`);
      let response = "";
      socket.on("data", (chunk) => {
        response += chunk.toString();
        if (!response.includes("\r\n")) return;
        socket.destroy();
        resume(Effect.succeed(Number(response.split(" ")[1])));
      });
      socket.once("error", (error) => resume(Effect.fail(error)));
      return Effect.sync(() => socket.destroy());
    });
  const connect = Effect.gen(function* () {
    const client = yield* Socket.makeWebSocket(`ws://127.0.0.1:${address.port}${target}`, {
      headers,
    }).pipe(Effect.provide(NodeWS.layerWebSocketConstructor));
    const phone = yield* client.reader;
    const writer = yield* client.writer;
    const session = yield* Deferred.await(attached);
    const local = yield* NodeSocket.makeNet(session.adbEndpoint);
    const tool = yield* local.reader;
    const output = yield* local.writer;
    return { phone, writer, session, tool, output };
  });
  return {
    share,
    ticket,
    credentials,
    authenticate,
    addresses,
    attempt,
    connect,
    awaitInvalidation,
    invalidation,
    detached: Deferred.await(detached),
    now,
  };
});

function header(command: string) {
  const bytes = Buffer.alloc(24);
  bytes.write(command);
  bytes.writeUInt32LE(~bytes.readUInt32LE() >>> 0, 20);
  return bytes;
}

describe("GET /api/android-share", () => {
  it.effect(
    "rejects spoofed forwarding, socket and authority mismatches before auth or upgrade",
    () =>
      Effect.gen(function* () {
        const { addresses, attempt, authenticate } = yield* setup();
        addresses.remoteAddress = "10.20.1.8";
        expect(
          yield* attempt({
            "x-forwarded-for": policy.proxyAddress,
            "x-real-ip": policy.phoneAddress,
          }),
        ).toBe(403);
        addresses.remoteAddress = policy.proxyAddress;
        addresses.localAddress = "10.20.1.8";
        expect(yield* attempt({ "x-forwarded-host": "phone.example:8443" })).toBe(403);
        addresses.localAddress = policy.serverAddress;
        for (const fields of [
          { host: "phone.example" },
          { host: ["phone.example:8443", "other.example"] },
          { "x-canicode-share-peer": [], "x-forwarded-for": policy.phoneAddress },
          { [grantHeader]: [] },
          { host: "other.example", "x-forwarded-host": "phone.example:8443" },
          { origin: "https://other.example" },
          { "x-canicode-share-peer": "10.20.1.8", "x-forwarded-for": policy.phoneAddress },
          { "x-canicode-share-peer": [policy.phoneAddress, policy.phoneAddress] },
          { [grantHeader]: "expired" },
          { [grantHeader]: "1970-01-01T00:00:00.000Z" },
        ]) {
          expect(yield* attempt(fields)).toBe(403);
        }
        expect(yield* attempt({}, `/other/..${target}`)).toBe(400);
        expect(yield* attempt({}, `${target}&port=5555`)).toBe(401);
        expect(yield* attempt({}, `${target}&wsTicket=other.ticket`)).toBe(401);
        expect(yield* attempt({ cookie: "user=browser" }, "/api/android-share?")).toBe(401);
        expect(authenticate).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "requires valid media auth, Android metadata, operate scope, live expiry and a stored key",
    () =>
      Effect.gen(function* () {
        const { credentials, attempt, ticket, awaitInvalidation, now } = yield* setup();
        credentials.accepted = false;
        expect(yield* attempt()).toBe(401);
        credentials.accepted = true;
        for (const changes of [
          { audience: "rpc" },
          { method: "browser-session-cookie" },
          { method: "bearer-access-token" },
          { scopes: [] },
          { client: { deviceType: "mobile", os: "iOS" } },
          { client: { deviceType: "desktop", os: "Android" } },
          { expiresAt: DateTime.makeUnsafe(now) },
          { proofKeyThumbprint: "wrong" },
        ] satisfies Partial<VerifiedWebSocketTicket>[]) {
          credentials.ticket = { ...ticket, ...changes };
          expect(yield* attempt({ "user-agent": "Android Mobile" })).toBe(401);
        }
        credentials.ticket = ticket;
        credentials.expired = true;
        expect(yield* attempt()).toBe(401);
        credentials.expired = false;
        credentials.key = Option.none();
        expect(yield* attempt()).toBe(401);
        expect(awaitInvalidation).not.toHaveBeenCalled();
      }),
  );

  it.effect("relays one wireless-debugging stream and revokes both sockets on invalidation", () =>
    Effect.gen(function* () {
      const { connect, attempt, share, ticket, awaitInvalidation, invalidation, detached, now } =
        yield* setup();
      const { phone, writer, tool, output, session } = yield* connect;
      expect(session.adbEndpoint.host).toBe("127.0.0.1");
      expect(session.adbEndpoint.serial).toBe(`127.0.0.1:${session.adbEndpoint.port}`);
      expect(Date.parse(session.expiresAt)).toBe(now + 600000);
      expect(awaitInvalidation).toHaveBeenCalledWith(ticket.sessionId, "session-key");
      expect(yield* attempt()).toBe(409);
      const connectPacket = header("CNXN");
      yield* output.write(connectPacket.subarray(0, 3));
      yield* output.write(connectPacket.subarray(3));
      expect(yield* phone.pull).toEqual([new Uint8Array(connectPacket)]);
      const tls = header("STLS");
      yield* writer.write(tls.subarray(0, 7));
      yield* writer.write(tls.subarray(7));
      expect(yield* tool.pull).toEqual([tls]);
      const second = yield* NodeSocket.makeNet(session.adbEndpoint);
      expect(yield* Effect.isFailure(second.reader)).toBe(true);
      yield* Deferred.succeed(invalidation, undefined);
      expect(yield* detached).toBe("session_invalidated");
      expect(yield* share.activeSession).toBeNull();
      expect(yield* Effect.isFailure(tool.pull)).toBe(true);
      expect(yield* Effect.isFailure(phone.pull)).toBe(true);
    }),
  );

  it.effect("rejects non-ADB clients without relaying their bytes", () =>
    Effect.gen(function* () {
      const { connect, detached } = yield* setup();
      const { output, phone } = yield* connect;
      yield* output.write("GET / HTTP/1.1\r\nHost: other\r\n\r\n");
      expect(yield* detached).toBe("transport_closed");
      expect(yield* Effect.isFailure(phone.pull)).toBe(true);
    }),
  );

  it.effect("tears down a parked relay when the phone closes", () =>
    Effect.gen(function* () {
      const { connect, detached, share } = yield* setup();
      const { writer, tool } = yield* connect;
      yield* writer.write(new Socket.CloseEvent(1000));
      yield* detached;
      expect(yield* Effect.isFailure(tool.pull)).toBe(true);
      expect((yield* share.advertisedState)?.lifecycleState).toBe("not_sharing");
    }),
  );
});
