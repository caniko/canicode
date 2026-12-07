// @effect-diagnostics nodeBuiltinImport:off -- Authenticate the loopback peer proxy before sending credentials.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics nodeBuiltinImport:off -- Open a direct socket to the native loopback proxy.
import * as NodeHttp from "node:http";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
// @effect-diagnostics nodeBuiltinImport:off -- Pin challenge and request to the exact same connected TCP socket.
import * as NodeNet from "node:net";
// @effect-diagnostics nodeBuiltinImport:off -- Bridge Node HTTP and Web streams with backpressure.
import * as NodeStream from "node:stream";
import type * as NodeStreamWeb from "node:stream/web";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as Undici from "undici";

import { CanicodeNativeClient } from "./CanicodeNativeClient.ts";
import { canonicalizeIpLiteral, isCanonicalLoopbackHost, parsePeerUrl } from "./PeerAddress.ts";
import type { VerifiedPeerRoute } from "./WgRouteGuard.ts";

const requireUndici = NodeModule.createRequire(import.meta.url);
type NodeDispatcher = NonNullable<RequestInit["dispatcher"]>;
let loopbackDispatcher: NodeDispatcher | undefined;

function directDispatcher(): NodeDispatcher {
  const { Agent, Dispatcher1Wrapper } = requireUndici("undici") as typeof Undici;
  // Node 22/24's built-in fetch still uses Undici's v1 dispatcher handler.
  return new Dispatcher1Wrapper(new Agent()) as unknown as NodeDispatcher;
}

const isNotRedirect = (status: number) => status < 300 || status >= 400;
type NativeHttpClient = Pick<CanicodeNativeClient["Service"], "wgPeerProxy"> &
  Partial<Pick<CanicodeNativeClient["Service"], "allowedCidrs">>;
type PeerRequestInit = Omit<RequestInit, "body"> & {
  body?: RequestInit["body"] | AsyncIterable<Uint8Array | string>;
};

async function openAuthenticatedProxyAgent(
  port: number,
  proxyToken: string,
  signal: AbortSignal | undefined,
): Promise<NodeHttp.Agent> {
  const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
  let used = false;
  const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
  const typedAgent = agent as NodeHttp.Agent & { createConnection: () => typeof socket };
  typedAgent.createConnection = () => {
    if (used) {
      throw new Error("Refused to open a second unauthenticated connection to the peer proxy.");
    }
    used = true;
    return socket;
  };
  const nonce = NodeCrypto.randomBytes(16).toString("hex");
  const expected = Buffer.from(
    NodeCrypto.createHmac("sha256", proxyToken).update(nonce).digest("hex"),
    "utf8",
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const challenge = NodeHttp.request(
        {
          agent,
          host: "127.0.0.1",
          port,
          method: "OPTIONS",
          path: "/__canicode_proxy_auth",
          headers: {
            "x-canicode-proxy-nonce": nonce,
            connection: "keep-alive",
          },
          signal,
        },
        (incoming) => {
          incoming.on("error", reject);
          const raw = incoming.headers["x-canicode-proxy-proof"];
          const proof = typeof raw === "string" ? Buffer.from(raw, "utf8") : undefined;
          const valid =
            incoming.statusCode === 200 &&
            proof !== undefined &&
            proof.length === expected.length &&
            NodeCrypto.timingSafeEqual(proof, expected);
          incoming.resume();
          incoming.once("end", () => {
            if (!valid) {
              reject(new Error("Native WireGuard proxy failed listener authentication."));
              return;
            }
            resolve();
          });
        },
      );
      challenge.on("error", reject);
      challenge.end();
    });
    return agent;
  } catch (cause) {
    agent.destroy();
    socket.destroy();
    throw cause;
  }
}

async function fetchThroughPeerProxy(
  wgInterface: string,
  url: URL,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  native: NativeHttpClient,
): Promise<Response> {
  const original = input instanceof Request ? input : undefined;
  const signal = init?.signal === null ? undefined : (init?.signal ?? original?.signal);
  signal?.throwIfAborted();
  const { proxyUrl, proxyToken } = await Effect.runPromise(native.wgPeerProxy(), { signal });
  signal?.throwIfAborted();
  const proxy = URL.parse(proxyUrl);
  if (
    proxy?.protocol !== "http:" ||
    proxy.hostname !== "127.0.0.1" ||
    !proxy.port ||
    proxy.username ||
    proxy.password ||
    !proxyToken
  ) {
    throw new Error("The native WireGuard proxy returned an invalid handle.");
  }

  const body = init?.body;
  const fixed = typeof body === "string" || body instanceof Uint8Array;
  // Request would copy a Uint8Array, including an entire handoff bundle.
  const request = fixed
    ? new Request(url, {
        method: init?.method ?? original?.method ?? "GET",
        headers: init?.headers ?? original?.headers ?? {},
      })
    : new Request(input, init);
  const headers = request.headers;
  if (fixed) {
    if (request.method === "GET" || request.method === "HEAD") {
      throw new TypeError("Request with GET/HEAD method cannot have body.");
    }
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
      const length = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
      headers.set("content-length", String(length));
    }
    if (typeof body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "text/plain;charset=UTF-8");
    }
  }
  const path = url.pathname + url.search;
  const proxyHeaders: Record<string, string> = Object.create(null);
  for (const [name, value] of headers) {
    if (!name.startsWith("x-canicode-")) proxyHeaders[name] = value;
  }
  proxyHeaders["x-canicode-proxy-auth"] = proxyToken;
  proxyHeaders["x-canicode-peer-target"] = url.origin + path;
  proxyHeaders["x-canicode-wg-interface"] = wgInterface;
  proxyHeaders.connection = "close";
  if (native.allowedCidrs?.length) {
    proxyHeaders["x-canicode-wg-cidrs"] = native.allowedCidrs.join(",");
  }

  const agent = await openAuthenticatedProxyAgent(Number(proxy.port), proxyToken, signal);
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  const fail = (cause: unknown) => {
    agent.destroy();
    reject(cause);
  };
  const outgoing = NodeHttp.request(
    proxy,
    { agent, method: request.method, path, headers: proxyHeaders, signal },
    (incoming) => {
      incoming.on("error", fail);
      incoming.once("close", () => agent.destroy());
      const status = incoming.statusCode ?? 502;
      if (!isNotRedirect(status)) {
        outgoing.destroy();
        fail(new Error(`Peer redirected the request (HTTP ${status}).`));
        return;
      }
      try {
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
          responseHeaders.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
        }
        const hasBody = request.method !== "HEAD" && status !== 204 && status !== 205;
        if (!hasBody) incoming.resume();
        resolve(
          new Response(
            hasBody
              ? (NodeStream.Readable.toWeb(incoming, {
                  strategy: {
                    highWaterMark: incoming.readableHighWaterMark,
                    size: (chunk: Uint8Array) => chunk.byteLength,
                  },
                }) as ReadableStream<Uint8Array>)
              : null,
            { status, headers: responseHeaders },
          ),
        );
      } catch (cause) {
        outgoing.destroy();
        fail(cause);
      }
    },
  );
  outgoing.on("error", fail);
  if (fixed) {
    outgoing.end(body);
  } else if (request.body) {
    NodeStream.pipeline(
      NodeStream.Readable.fromWeb(request.body as NodeStreamWeb.ReadableStream<Uint8Array>),
      outgoing,
      (error) => {
        if (error) fail(error);
      },
    );
  } else {
    outgoing.end();
  }
  return promise;
}

export async function peerFetch(
  route: VerifiedPeerRoute,
  input: Parameters<typeof fetch>[0],
  init?: PeerRequestInit,
  native?: NativeHttpClient,
): Promise<Response> {
  const url =
    typeof input === "string"
      ? parsePeerUrl(input)
      : input instanceof URL
        ? input
        : new URL(input.url);
  if (!url || url.origin !== route.url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error("Peer request does not match the verified origin.");
  }
  const body = init?.body;
  // Node's Fetch and Request support async iterables as well as Web streams.
  const options: RequestInit | undefined =
    body &&
    typeof body === "object" &&
    (body instanceof ReadableStream || Symbol.asyncIterator in body)
      ? ({ ...init, body, duplex: "half" } as RequestInit)
      : (init as RequestInit | undefined);
  let dispatcher: NodeDispatcher | undefined;
  if (url.protocol === "http:") {
    const ip = canonicalizeIpLiteral(url.hostname);
    if (!ip) throw new Error("Plain HTTP peer requests require a pinned IP address.");
    if (isCanonicalLoopbackHost(ip)) {
      dispatcher = loopbackDispatcher ??= directDispatcher();
    } else {
      if (!route.wgInterface || !native) {
        throw new Error("Plain HTTP peer requests require the native WireGuard transport.");
      }
      return fetchThroughPeerProxy(route.wgInterface, url, input, options, native);
    }
  }
  // Never reuse a caller's dispatcher. The loopback dispatcher adapts its Undici API to Node fetch.
  const { dispatcher: _ignored, ...requestOptions } = options ?? {};
  const request: RequestInit = { ...requestOptions, redirect: "manual" };
  if (dispatcher !== undefined) {
    request.dispatcher = dispatcher;
  }
  // @effect-diagnostics globalFetch:off -- This adapter supplies the fetch implementation to Effect.
  const response = await fetch(input, request);
  if (!isNotRedirect(response.status)) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Peer redirected the request (HTTP ${response.status}).`);
  }
  return response;
}

export const peerHttpClient = (client: HttpClient.HttpClient, route: VerifiedPeerRoute) =>
  HttpClient.transform(client, (response) => {
    const withPeerFetch = (native?: NativeHttpClient) =>
      response.pipe(
        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
          peerFetch(route, input, init, native),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      );
    return route.wgInterface
      ? Effect.flatMap(Effect.serviceOption(CanicodeNativeClient), (native) =>
          withPeerFetch(Option.getOrUndefined(native)),
        )
      : withPeerFetch();
  }).pipe(HttpClient.filterStatus(isNotRedirect));
