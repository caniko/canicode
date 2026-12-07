// @effect-diagnostics nodeBuiltinImport:off -- Sign the fixture's real socket challenge.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics nodeBuiltinImport:off -- Exercise streaming over a real loopback socket.
import * as NodeHttp from "node:http";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { onTestFinished, vi } from "vite-plus/test";

import { CanicodeNativeClient, NativeError } from "./CanicodeNativeClient.ts";
import { peerFetch, peerHttpClient } from "./PeerHttp.ts";

const route = { url: "http://192.0.2.1:3773", wgInterface: "wg-test" };
const url = `${route.url}/mcp?test=1`;

const proxyToken = "0123456789abcdef";

async function openProxy(handler: NodeHttp.RequestListener, authenticate = true) {
  const server = NodeHttp.createServer((request, response) => {
    if (authenticate && request.method === "OPTIONS" && request.url === "/__canicode_proxy_auth") {
      const nonce = request.headers["x-canicode-proxy-nonce"];
      if (typeof nonce !== "string") {
        response.writeHead(400).end();
        return;
      }
      const proof = NodeCrypto.createHmac("sha256", proxyToken).update(nonce).digest("hex");
      response.writeHead(200, { "x-canicode-proxy-proof": proof, "content-length": "0" }).end();
      return;
    }
    handler(request, response);
  });
  onTestFinished(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing proxy address");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  return {
    wgPeerProxy: () => Effect.succeed({ proxyUrl, proxyToken }),
  };
}

it.live("proxies binary requests with the verified route, not caller-supplied proxy headers", () =>
  Effect.gen(function* () {
    const received = Promise.withResolvers<{
      method: string | undefined;
      path: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: Buffer;
    }>();
    const proxy = yield* Effect.promise(() =>
      openProxy((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          received.resolve({
            method: request.method,
            path: request.url,
            headers: request.headers,
            body: Buffer.concat(chunks),
          });
          response.writeHead(201, { "content-type": "application/octet-stream" });
          response.end(Buffer.from([0, 255]));
        });
      }),
    );
    const client = yield* HttpClient.HttpClient;
    const native = yield* CanicodeNativeClient;
    const response = yield* peerHttpClient(client, route)
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeaders({
            authorization: "Bearer fixture",
            "X-Canicode-Proxy-Auth": "ignored",
            "X-Canicode-Peer-Target": "ignored",
            "X-Canicode-Wg-Interface": "ignored",
            "X-Canicode-Wg-Cidrs": "ignored",
          }),
          HttpClientRequest.bodyUint8Array(new Uint8Array([0, 254])),
        ),
      )
      .pipe(
        Effect.provideService(CanicodeNativeClient, {
          ...native,
          ...proxy,
          allowedCidrs: ["192.0.2.0/24", "2001:db8::/32"],
        }),
      );
    expect(yield* Effect.promise(() => received.promise)).toEqual({
      method: "POST",
      path: "/mcp?test=1",
      headers: expect.objectContaining({
        authorization: "Bearer fixture",
        "content-length": "2",
        "content-type": "application/octet-stream",
        "x-canicode-proxy-auth": proxyToken,
        "x-canicode-peer-target": url,
        "x-canicode-wg-interface": route.wgInterface,
        "x-canicode-wg-cidrs": "192.0.2.0/24,2001:db8::/32",
      }),
      body: Buffer.from([0, 254]),
    });
    expect(response.status).toBe(201);
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    expect(new Uint8Array(yield* response.arrayBuffer)).toEqual(new Uint8Array([0, 255]));
  }).pipe(Effect.provide([FetchHttpClient.layer, CanicodeNativeClient.layerDisabled])),
);

it("delivers an SSE event before the upstream ends", async () => {
  const finish = Promise.withResolvers<void>();
  const first = "data: first\n\n";
  const second = "data: second\n\n";
  const proxy = await openProxy((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" }).write(first);
    void finish.promise.then(() => response.end(second));
  });
  try {
    const response = await peerFetch(route, url, undefined, proxy);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (text.length < first.length) {
      const next = await reader.read();
      if (next.done) throw new Error("SSE ended before the first event");
      text += next.value;
    }
    expect(text).toBe(first);
    finish.resolve();
    for (let next = await reader.read(); !next.done; next = await reader.read()) text += next.value;
    expect(text).toBe(first + second);
  } finally {
    finish.resolve();
  }
});

it("starts a 51 MiB Web Stream upload before the producer finishes", async () => {
  const started = Promise.withResolvers<void>();
  const uploaded = Promise.withResolvers<number>();
  const chunk = new Uint8Array(1024 * 1024);
  let chunks = 0;
  const proxy = await openProxy((request, response) => {
    let bytes = 0;
    request.on("data", (data: Buffer) => {
      bytes += data.length;
      started.resolve();
    });
    request.on("end", () => {
      uploaded.resolve(bytes);
      response.writeHead(204).end();
    });
  });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunks !== 0) await started.promise;
      controller.enqueue(chunk);
      if (++chunks === 51) controller.close();
    },
  });
  const response = await peerFetch(route, url, { method: "POST", body }, proxy);
  expect(response.status).toBe(204);
  expect(response.body).toBeNull();
  expect(await uploaded.promise).toBe(51 * chunk.byteLength);
});

it.each([
  ["string", "héllo"],
  [
    "async iterable",
    (async function* () {
      yield new TextEncoder().encode("hé");
      yield new TextEncoder().encode("llo");
    })(),
  ],
] as const)("forwards a %s body without adding unconfigured CIDRs", async (_kind, body) => {
  const proxy = await openProxy((request, response) => {
    response.writeHead(200, { "x-has-cidrs": String("x-canicode-wg-cidrs" in request.headers) });
    request.pipe(response);
  });
  const response = await peerFetch(
    route,
    url,
    { method: "POST", body, headers: { "X-Canicode-Wg-Cidrs": "ignored" } },
    proxy,
  );
  expect(response.headers.get("x-has-cidrs")).toBe("false");
  expect(await response.text()).toBe("héllo");
});

it.each([false, true])("closes the proxy on abort (headers received: %s)", async (afterHeaders) => {
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const proxy = await openProxy((_request, response) => {
    response.once("close", closed.resolve);
    if (afterHeaders) response.flushHeaders();
    started.resolve();
  });
  const controller = new AbortController();
  const request = peerFetch(route, url, { signal: controller.signal }, proxy);
  const pending = afterHeaders ? (await request).text() : request;
  const aborted = expect(pending).rejects.toThrow();
  await started.promise;
  controller.abort();
  await aborted;
  await closed.promise;
});

it.live(
  "fails closed when the native service is missing, disabled, or rejects proxy acquisition",
  () =>
    Effect.gen(function* () {
      using nodeFetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected Node fetch"));
      yield* Effect.promise(() =>
        expect(peerFetch(route, url)).rejects.toThrow("require the native WireGuard transport"),
      );
      const disabled = yield* CanicodeNativeClient;
      yield* Effect.promise(async () => {
        await expect(peerFetch(route, url, undefined, disabled)).rejects.toThrow(
          "canicode-native wg.peerProxy: unavailable",
        );
        await expect(
          peerFetch(route, url, undefined, {
            wgPeerProxy: () =>
              Effect.fail(new NativeError({ op: "wg.peerProxy", reason: "native" })),
          }),
        ).rejects.toThrow("canicode-native wg.peerProxy: native");
        expect(nodeFetch).not.toHaveBeenCalled();
      });
    }).pipe(Effect.provide(CanicodeNativeClient.layerDisabled)),
);

it.each([307, 308])("rejects proxy HTTP %i redirects without following them", async (status) => {
  let requests = 0;
  const proxy = await openProxy((_request, response) => {
    requests++;
    response.writeHead(status, { location: "/redirected" }).end();
  });
  await expect(peerFetch(route, url, undefined, proxy)).rejects.toThrow(
    `Peer redirected the request (HTTP ${status})`,
  );
  expect(requests).toBe(1);
});

it("authenticates the proxy listener before sending any peer credentials", async () => {
  const observedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const rogue = await openProxy((request, response) => {
    observedHeaders.push({ ...request.headers });
    response.writeHead(200, { "x-canicode-proxy-proof": "0".repeat(64) }).end();
  }, false);
  await expect(
    peerFetch(route, url, { headers: { authorization: "Bearer secret-peer-token" } }, rogue),
  ).rejects.toThrow("failed listener authentication");
  expect(observedHeaders).toHaveLength(1);
  expect(observedHeaders[0]!.authorization).toBeUndefined();
  expect(observedHeaders[0]!["x-canicode-proxy-auth"]).toBeUndefined();
  expect(observedHeaders[0]!["x-canicode-peer-target"]).toBeUndefined();
});
