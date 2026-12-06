// @effect-diagnostics nodeBuiltinImport:off - Exercise actual TCP, HTTP, TLS and WebSocket boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveBinary } from "./CanicodeNativeBinary.ts";
import * as Edge from "./CanicodeEdgeSupervisor.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const onceEvent = <T = unknown>(
  emitter: { once(event: string, listener: (...args: ReadonlyArray<T>) => void): unknown },
  event: string,
) =>
  new Promise<ReadonlyArray<T>>((resolve) => {
    emitter.once(event, (...args) => resolve(args));
  });

const httpRequest = (url: string, ca?: Uint8Array) => {
  const { promise, resolve, reject } = Promise.withResolvers<{
    readonly status: number | undefined;
    readonly body: string;
  }>();
  const request = (ca ? NodeHttps.get : NodeHttp.get)(
    url,
    { agent: false, ca: ca && Buffer.from(ca) },
    (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () => resolve({ status: response.statusCode, body }));
      response.on("error", reject);
    },
  );
  request.on("error", reject);
  return promise;
};

// The standalone JS test job does not build Rust. A native build or CANICODE_NATIVE_BIN enables this test.
it.live(
  "proxies HTTP and WebSocket traffic over a trusted loopback TLS edge, then tears down the child",
  () =>
    Effect.gen(function* () {
      const binary = yield* resolveBinary();
      if (!binary) {
        const env = yield* HostProcess.Environment;
        if (env.CANICODE_NATIVE_BIN) {
          throw new Error("CANICODE_NATIVE_BIN is not an executable");
        }
        return;
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-edge-live-" });
      yield* Effect.promise(() => execFile(binary, ["tls", "init", "--out", dir, "--days", "1"]));
      const tls = {
        cert: path.join(dir, "server-cert.pem"),
        key: path.join(dir, "server-key.pem"),
      };
      const ca = yield* fs.readFile(path.join(dir, "ca-cert.pem"));
      const upstream = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeHttp.createServer((request, response) => {
            response.end(`${request.url} ${request.headers["x-forwarded-proto"]}`);
          });
          const wss = new NodeWS.WebSocketServer({ server });
          wss.on("connection", (client, request) => {
            client.on("message", (data) => client.send(`${request.url} ${data.toString()}`));
          });
          await onceEvent(server.listen(0, "127.0.0.1"), "listening");
          return { server, wss };
        }),
        ({ server, wss }) =>
          Effect.promise(async () => {
            for (const client of wss.clients) client.terminate();
            wss.close();
            await server[Symbol.asyncDispose]();
          }),
      );
      const address = upstream.server.address();
      if (!address || typeof address === "string") throw new Error("No upstream listener");
      const { url, closed } = yield* Effect.scoped(
        Effect.gen(function* () {
          const { endpoint } = yield* Edge.start({
            upstreamPort: address.port,
            edgePort: 0,
            requireWireguard: false,
            tls,
          }).pipe(Effect.provideService(HostProcess.Environment, { CANICODE_NATIVE_BIN: binary }));
          const url = endpoint.edgeUrl;
          expect(url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/u);
          expect(Number(new URL(url).port)).not.toBe(address.port);
          expect(yield* Effect.promise(() => httpRequest(`${url}/health`, ca))).toEqual({
            status: 200,
            body: "/health https",
          });
          const ws = new NodeWS.WebSocket(`${url.replace(/^https:/u, "wss:")}/ws?transport=pty`, {
            ca: Buffer.from(ca),
          });
          ws.on("error", () => undefined);
          const closed = Promise.withResolvers<void>();
          ws.once("close", closed.resolve);
          yield* Effect.promise(async () => {
            await onceEvent(ws, "open");
            const received = onceEvent(ws, "message");
            ws.send("ping");
            const [message] = await received;
            expect(String(message)).toBe("/ws?transport=pty ping");
          });
          return { url, closed: closed.promise };
        }),
      );
      yield* Effect.promise(() => closed);
      yield* Effect.promise(() =>
        expect(httpRequest(`${url}/health`, ca)).rejects.toMatchObject({ code: "ECONNREFUSED" }),
      );
      expect(
        yield* Effect.promise(() => httpRequest(`http://127.0.0.1:${address.port}/health`)),
      ).toEqual({ status: 200, body: "/health undefined" });
    }).pipe(Effect.provide(NodeServices.layer)),
);
