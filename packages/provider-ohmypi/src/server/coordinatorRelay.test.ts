// @effect-diagnostics nodeBuiltinImport:off -- Exercise the real HTTP and Unix socket boundary.
import { once } from "node:events";
import * as Http from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { coordinatorRelay } from "./coordinatorRelay.ts";

it.live.skipIf(process.platform !== "linux")(
  "confines a coordinator connection to its own MCP route and lifetime",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const calls: unknown[] = [];
      const host = Http.createServer((request, response) => {
        calls.push([request.url, request.headers.authorization, request.headers["mcp-session-id"]]);
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          host.close();
        }),
      );
      yield* Effect.promise(() => once(host.listen(0, "127.0.0.1"), "listening"));
      const address = host.address();
      if (!address || typeof address === "string") throw new Error("Missing local HTTP listener");
      const session = {
        threadId: ThreadId.make("coordinator"),
        environmentId: EnvironmentId.make("local"),
        providerInstanceId: ProviderInstanceId.make("ohmypi"),
        providerSessionId: "one",
        endpoint: `http://127.0.0.1:${address.port}/mcp`,
        authorizationHeader: "Bearer scoped-test",
        browserToolsAvailable: false,
      };
      expect((yield* Effect.flip(coordinatorRelay(fs, session))).message).toContain(
        "coordinator endpoint",
      );
      const path = yield* Effect.scoped(
        Effect.gen(function* () {
          const socketPath = yield* coordinatorRelay(fs, { ...session, scopedCoordinator: true });
          const post = (path: string) =>
            Effect.promise(async () => {
              const request = Http.request({
                socketPath,
                method: "POST",
                path,
                headers: { authorization: "Bearer caller-test", "mcp-session-id": "child" },
              });
              const response = once(request, "response");
              request.end("{}");
              const [reply] = await response;
              reply.resume();
              return reply.statusCode;
            });
          expect(yield* post("/mcp/up/tools")).toBe(404);
          expect(yield* post("/mcp")).toBe(200);
          expect(calls).toEqual([["/mcp", "Bearer scoped-test", "child"]]);
          return socketPath;
        }),
      );
      expect(yield* fs.exists(path)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
