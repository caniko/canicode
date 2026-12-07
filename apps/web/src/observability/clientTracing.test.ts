import { afterEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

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

it.effect("uses the runtime opt-in, keeps credentials, and refuses trace exporter redirects", () =>
  Effect.gen(function* () {
    const sent = Promise.withResolvers<RequestInit | undefined>();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      sent.resolve(init);
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("window", { location: { origin: "https://canicode.example" } });
    vi.stubGlobal("fetch", fetch);
    const trace = (name: string) => Effect.void.pipe(Effect.withSpan(name));

    yield* Effect.promise(() => configureClientTracing(false));
    yield* trace("before-opt-in");
    expect(fetch).not.toHaveBeenCalled();

    yield* Effect.promise(() => configureClientTracing(true));
    yield* trace("after-opt-in");
    expect(yield* Effect.promise(() => sent.promise)).toMatchObject({
      credentials: "include",
      redirect: "error",
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://canicode.example/api/observability/v1/traces",
    );

    yield* Effect.promise(() => configureClientTracing(false));
    yield* trace("after-opt-out");
    expect(fetch).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(ClientTracer.layer)),
);
