import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  LOCAL_DEVICE_HOST_ID,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import type * as DeviceHost from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import { readScreenshotFixture } from "./__fixtures__/screenshots.ts";

const screenshotPng = await readScreenshotFixture("small-landscape.png");
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const fixture = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  fail = false,
  authError?: EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError,
  upstream?: DeviceHost.DeviceHostReady["upstream"],
  response?: Response,
  invalidated?: Promise<void>,
  disconnected?: AbortSignal,
) => {
  let finalized = 0;
  const requests: string[] = [];
  const screenshots: Array<Parameters<DeviceService.DeviceService["Service"]["screenshot"]>[0]> =
    [];
  const headers: Array<Readonly<Record<string, string>>> = [];
  const unexpectedOperation = Effect.die("Unexpected device operation");
  const client = HttpClient.make((request, _url, signal) =>
    Effect.gen(function* () {
      requests.push(request.url);
      headers.push(request.headers);
      signal.addEventListener("abort", () => {
        finalized++;
      });
      if (fail) return yield* Effect.die(new Error("upstream failed"));
      if (response) return HttpClientResponse.fromWeb(request, response);
      return HttpClientResponse.fromWeb(
        request,
        new Response("frame", {
          headers: {
            "set-cookie": "upstream=1",
            "clear-site-data": '"*"',
            "content-type": "text/html",
            "content-security-policy": "script-src *",
          },
        }),
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    DeviceHubProxy.layer.pipe(
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            authError
              ? Effect.fail(authError)
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes,
                }),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(DeviceService.DeviceService)({
          currentReadiness: (hostId) =>
            Effect.succeed({
              hostId: hostId ?? LOCAL_DEVICE_HOST_ID,
              nodePath: "node",
              hub: { origin: "http://hub.test", token: "hub-token" },
              devices: {
                ...(disconnected ? { disconnected } : {}),
                list: unexpectedOperation,
                boot: () => unexpectedOperation,
                attach: () => unexpectedOperation,
                shutdown: () => unexpectedOperation,
                screenshot: () => unexpectedOperation,
              },
              run: () => unexpectedOperation,
              helpers: { serveSimAxSettings: null, serveSimCli: null },
              ...(upstream ? { upstream } : {}),
            }),
          screenshot: (input) =>
            Effect.sync(() => {
              screenshots.push(input);
              return {
                device: {
                  hostId: input.hostId ?? LOCAL_DEVICE_HOST_ID,
                  id: input.deviceId,
                  platform: "ios",
                  name: "Phone",
                  version: "27.0",
                  booted: true,
                  physical: false,
                },
                png: screenshotPng,
              };
            }),
        }),
      ),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provideMerge(
        Layer.mock(SessionStore.SessionStore, {
          cookieName: "test",
          legacyCookieName: undefined,
          awaitInvalidation: () => (invalidated ? Effect.promise(() => invalidated) : Effect.never),
        }),
      ),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return { handler, requests, screenshots, headers, finalized: () => finalized };
};

describe("device hub proxy", () => {
  it("releases the upstream response after forwarding its body and strips tickets", async () => {
    const { handler, requests, finalized } = fixture([AuthOrchestrationReadScope]);
    const response = await handler(
      new Request("http://t3.test/api/device-hub/api/devices?wsTicket=secret"),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("frame");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("clear-site-data")).toBeNull();
    // Opened as a page, a hub response gets an opaque origin and no script.
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(requests).toEqual(["http://hub.test/api/devices"]);
    expect(finalized()).toBe(1);
  });

  it("stops an open HTTP stream and releases its upstream on session invalidation", async () => {
    const invalidated = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array([1])),
    });
    const { handler, finalized } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      undefined,
      new Response(stream),
      invalidated.promise,
    );
    const response = await handler(
      new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/device/stream.avcc"),
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([1]) });
    invalidated.resolve();
    expect((await reader.read()).done).toBe(true);
    expect(finalized()).toBe(1);
  });

  it.each([401, 403, 502, 302])("strips authenticated hub diagnostics on %i", async (status) => {
    const token = "private-control-token";
    const { handler, headers, finalized } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      (path) =>
        Effect.succeed({
          url: `http://hub.test${path}`,
          headers: { authorization: `Bearer ${token}` },
          protocols: [],
        }),
      new Response(`Bearer ${token}`, {
        status,
        headers: { location: `/retry?token=${token}`, "x-hub-error": token },
      }),
    );
    const response = await handler(
      new Request(
        "http://t3.test/api/device-hub/vendor/serve-sim/helper/id/stream.avcc?hostId=x86sim:local",
      ),
    );
    expect(headers[0]?.authorization).toBe(`Bearer ${token}`);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-hub-error")).toBeNull();
    expect(finalized()).toBe(1);
  });

  it("releases a live HTTP stream when the host generation stops", async () => {
    const host = new AbortController();
    const { handler, finalized } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      undefined,
      new Response(new ReadableStream({ start: (c) => c.enqueue(Uint8Array.of(42)) })),
      undefined,
      host.signal,
    );
    const response = await handler(
      new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/id/stream.avcc"),
    );
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(42));
    host.abort();
    expect((await reader.read()).done).toBe(true);
    expect(finalized()).toBe(1);
  });

  it.each(["/vendor/serve-sim/helper/ws"])(
    "rejects input socket %s for a read-only session",
    async (path) => {
      const { handler, requests } = fixture([AuthOrchestrationReadScope]);
      const response = await handler(
        new Request(`http://t3.test/api/device-hub${path}`, { headers: { upgrade: "websocket" } }),
      );
      expect(response.status).toBe(403);
      expect(requests).toEqual([]);
    },
  );

  it("requires operate scope for stream tuning", async () => {
    const readOnly = fixture([AuthOrchestrationReadScope]);
    const path = "http://t3.test/api/device-hub/vendor/serve-emu/api/stream-settings";
    expect((await readOnly.handler(new Request(path, { method: "POST" }))).status).toBe(403);
    const operator = fixture([AuthOrchestrationOperateScope]);
    const response = await operator.handler(new Request(path, { method: "POST" }));
    expect(response.status).toBe(200);
    await response.text();
  });

  it("lets a viewer negotiate a WebRTC stream with read scope", async () => {
    const { handler, requests, headers } = fixture([AuthOrchestrationReadScope]);
    const offer = await handler(
      new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/udid-1/webrtc/offer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"type":"offer"}',
      }),
    );
    expect(offer.status).toBe(200);
    await offer.text();
    expect(requests).toEqual(["http://hub.test/vendor/serve-sim/helper/udid-1/webrtc/offer"]);
    expect(headers[0]?.["content-type"]).toBe("application/json");
  });

  it("lets a viewer read Android stream capabilities and signal WebRTC with read scope", async () => {
    const { handler, requests } = fixture([AuthOrchestrationReadScope]);
    const hub = "http://t3.test/api/device-hub/vendor/serve-emu";
    const api = await handler(new Request(`${hub}/api?device=session-1`));
    expect(api.status).toBe(200);
    await api.text();
    for (const action of ["offer", "close"]) {
      const signal = await handler(
        new Request(`${hub}/webrtc/${action}?device=session-1`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"sessionId":"viewer"}',
        }),
      );
      expect(signal.status).toBe(200);
      await signal.text();
    }
    expect(requests).toEqual([
      "http://hub.test/vendor/serve-emu/api?device=session-1",
      "http://hub.test/vendor/serve-emu/webrtc/offer?device=session-1",
      "http://hub.test/vendor/serve-emu/webrtc/close?device=session-1",
    ]);
    expect((await handler(new Request(`${hub}/api`, { method: "POST" }))).status).toBe(405);
    expect((await handler(new Request(`${hub}/webrtc/offer`))).status).toBe(405);
  });

  it("sends requests a host routes itself to its upstream with its credentials", async () => {
    const { handler, requests, headers } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      (hubPath, search) =>
        Effect.succeed(
          hubPath === "/vendor/serve-sim/api"
            ? {
                url: `https://session.test${hubPath.slice("/vendor/serve-sim".length)}?${search}`,
                headers: { authorization: "Bearer session-token" },
                protocols: [],
              }
            : null,
        ),
    );
    const routed = await handler(
      new Request("http://t3.test/api/device-hub/vendor/serve-sim/api?device=udid-1&hostId=eas", {
        headers: { authorization: "Bearer environment-token" },
      }),
    );
    expect(routed.status).toBe(200);
    expect(routed.headers.get("set-cookie")).toBeNull();
    await routed.text();
    expect(requests).toEqual(["https://session.test/api?device=udid-1"]);
    expect(headers[0]?.authorization).toBe("Bearer session-token");
    const unrouted = await handler(
      new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/udid-2/stream.mjpeg"),
    );
    expect(unrouted.status).toBe(404);
    expect(requests).toHaveLength(1);
  });

  it("never forwards the vendor shell endpoint", async () => {
    const { handler, requests } = fixture([AuthOrchestrationOperateScope]);
    expect(
      (
        await handler(
          new Request("http://t3.test/api/device-hub/vendor/serve-sim/exec", { method: "POST" }),
        )
      ).status,
    ).toBe(404);
    expect(requests).toEqual([]);
  });

  it.each(["serve-sim"])(
    "captures %s screenshots through hosts with their own stream routing",
    async (vendor) => {
      const { handler, requests, screenshots } = fixture(
        [AuthOrchestrationReadScope],
        false,
        undefined,
        () => Effect.succeed(null),
      );
      const response = await handler(
        new Request(
          `http://t3.test/api/device-hub/vendor/${vendor}/api/screenshot?device=udid-1&hostId=pool`,
          {
            method: "POST",
          },
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(screenshotPng.equals(new Uint8Array(await response.arrayBuffer()))).toBe(true);
      expect(requests).toEqual([]);
      expect(screenshots).toEqual([{ hostId: "pool", deviceId: "udid-1" }]);
    },
  );
});

it.each([
  [new EnvironmentAuth.ServerAuthMissingCredentialError({}), 401],
  [
    new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
      cause: new Error("private credential diagnostic"),
    }),
    500,
  ],
] as const)("translates authentication failure to HTTP %s", async (error, status) => {
  const { handler, requests } = fixture([], false, error);
  const response = await handler(new Request("http://t3.test/api/device-hub/api/devices"));
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("private credential diagnostic");
  expect(requests).toEqual([]);
});
