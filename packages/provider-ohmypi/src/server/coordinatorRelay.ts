import { once } from "node:events";
import * as Http from "node:http";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";

// The private network namespace has no host loopback. Keep the bearer on this
// side of a per-session socket; never proxy an agent-supplied route or headers.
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
    return yield* Effect.fail(new Error("Missing local coordinator endpoint"));
  }
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "omp-" });
  const socket = `${directory}/coordinator.sock`;
  const server = Http.createServer((request, response) => {
    if (request.url !== "/mcp" || !["POST", "DELETE", "GET"].includes(request.method ?? "")) {
      response.writeHead(404).end();
      return;
    }
    const headers: Http.OutgoingHttpHeaders = {
      authorization: session.authorizationHeader,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    for (const key of ["mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
      const value = request.headers[key];
      if (typeof value === "string") headers[key] = value;
    }
    const upstream = Http.request(endpoint, { method: request.method, headers }, (reply) => {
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
  yield* Effect.tryPromise(() => once(server.listen(socket), "listening"));
  return socket;
});
