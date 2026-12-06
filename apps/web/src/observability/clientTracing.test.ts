import * as Effect from "effect/Effect";
import { afterEach, expect, it, vi } from "vite-plus/test";

import * as ClientTracer from "./clientTracer";
import { configureClientTracing } from "./clientTracing";

vi.mock("../environments/primary", () => ({
  resolvePrimaryEnvironmentHttpUrl: (path: string) => `https://canicode.example${path}`,
}));
vi.mock("../environments/primary/target", () => ({
  resolvePrimaryEnvironmentHttpUrl: (path: string) => `https://canicode.example${path}`,
}));

afterEach(async () => {
  await configureClientTracing(false);
  vi.unstubAllGlobals();
});

it("uses the runtime opt-in, keeps credentials, and refuses trace exporter redirects", async () => {
  const sent = Promise.withResolvers<RequestInit | undefined>();
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    sent.resolve(init);
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("window", { location: { origin: "https://canicode.example" } });
  vi.stubGlobal("fetch", fetch);
  const trace = (name: string) =>
    Effect.runPromise(Effect.void.pipe(Effect.withSpan(name), Effect.provide(ClientTracer.layer)));

  await configureClientTracing(false);
  await trace("before-opt-in");
  expect(fetch).not.toHaveBeenCalled();

  await configureClientTracing(true);
  await trace("after-opt-in");
  expect(await sent.promise).toMatchObject({ credentials: "include", redirect: "error" });
  expect(String(fetch.mock.calls[0]?.[0])).toBe(
    "https://canicode.example/api/observability/v1/traces",
  );

  await configureClientTracing(false);
  await trace("after-opt-out");
  expect(fetch).toHaveBeenCalledTimes(1);
});
