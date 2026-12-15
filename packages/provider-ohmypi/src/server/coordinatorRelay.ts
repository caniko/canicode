// @effect-diagnostics nodeBuiltinImport:off -- Stream HTTP between a Unix listener and host loopback.
import * as NodeHttp from "node:http";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { OmpProcessError } from "./process.ts";

// The private network namespace has no host loopback. Keep the bearer on this
// side of a per-session socket; allow only MCP routing and session headers.
export const coordinatorRelay = Effect.fn("omp.coordinatorRelay")(function* (
  fs: FileSystem.FileSystem,
  session: McpProviderSessionConfig,
) {
  const endpoint = new URL(session.endpoint);
  if (
    !session.scopedCoordinator ||
    endpoint.protocol !== "http:" ||
    endpoint.pathname !== "/mcp" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)
  ) {
    return yield* new OmpProcessError({ detail: "Missing local coordinator endpoint" });
  }
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "omp-" });
  const socket = `${directory}/coordinator.sock`;
  const server = NodeHttp.createServer((request, response) => {
    if (request.url !== "/mcp" || !["POST", "DELETE", "GET"].includes(request.method ?? "")) {
      response.writeHead(404).end();
      return;
    }
    const headers: NodeHttp.OutgoingHttpHeaders = {
      authorization: session.authorizationHeader,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    for (const key of [
      "mcp-session-id",
      "mcp-protocol-version",
      "mcp-method",
      "mcp-name",
      "last-event-id",
    ]) {
      const value = request.headers[key];
      if (typeof value === "string") headers[key] = value;
    }
    const upstream = NodeHttp.request(endpoint, { method: request.method, headers }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.on("error", () => response.destroy());
      reply.pipe(response);
    });
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.on("error", () => upstream.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.close();
      server.closeAllConnections();
    }),
  );
  yield* Effect.callback<void, OmpProcessError>((resume) => {
    server.once("error", (error) =>
      resume(Effect.fail(new OmpProcessError({ detail: error.message }))),
    );
    server.listen(socket, () => resume(Effect.void));
  });
  return socket;
});
