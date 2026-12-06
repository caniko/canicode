import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { makeCliproxyApi } from "./cliproxyApi.ts";

const hub = {
  url: "http://hub.test:8317/proxy/management.html",
  managementKey: "management-secret",
} as const;

describe("CLIProxyAPI usage limit sources", () => {
  it.effect(
    "reads local management data without asking the hub to forward provider credentials",
    () =>
      Effect.gen(function* () {
        const files = [
          {
            id: "codex.json",
            provider: "codex",
            email: "codex@example.test",
            id_token: { chatgpt_account_id: "workspace", plan_type: "pro" },
          },
          { id: "claude.json", provider: "claude" },
          { id: "grok.json", provider: "xai" },
          { id: "disabled.json", provider: "codex", disabled: true },
          { id: "unknown.json", provider: "unknown" },
        ];
        const visited = new Set<string>();
        const http = HttpClient.make((request) =>
          Effect.sync(() => {
            expect(request.method).toBe("GET");
            expect(request.headers.authorization).toBe("Bearer management-secret");
            const url = new URL(request.url);
            expect(url.origin).toBe("http://hub.test:8317");
            if (url.pathname === "/proxy/v0/management/auth-files") {
              return HttpClientResponse.fromWeb(request, Response.json({ files }));
            }
            expect(url.pathname).toBe("/proxy/v0/management/auth-files/models");
            const name = url.searchParams.get("name")!;
            visited.add(name);
            return HttpClientResponse.fromWeb(
              request,
              name === "codex.json"
                ? Response.json({ models: [{ id: "gpt-5.4" }] })
                : Response.json({}, { status: 404 }),
            );
          }),
        );
        const api = yield* makeCliproxyApi.pipe(Effect.provideService(HttpClient.HttpClient, http));
        const result = yield* api.readAccounts(hub);
        expect(visited).toEqual(new Set(["codex.json", "claude.json", "grok.json"]));
        expect(result.unreadProviders).toEqual(["unknown"]);
        expect(result.accounts).toMatchObject([
          {
            driver: "codex",
            email: "codex@example.test",
            workspaceId: "workspace",
            models: ["gpt-5.4"],
          },
          { driver: "claudeAgent" },
          { driver: "grok" },
        ]);
        for (const { usageLimits } of result.accounts) {
          expect(usageLimits.windows).toEqual([]);
          expect(usageLimits.resetCredits).toBeUndefined();
        }
      }),
  );

  it.effect("does not follow a redirect with the management credential", () =>
    Effect.gen(function* () {
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        if (init?.redirect === "error") throw new TypeError("fetch failed");
        return Response.json({ files: [] });
      };
      const result = yield* Effect.gen(function* () {
        const api = yield* makeCliproxyApi;
        return yield* api.readAccounts(hub).pipe(Effect.result);
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect(result._tag).toBe("Failure");
    }),
  );
});
