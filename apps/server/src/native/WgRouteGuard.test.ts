import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { CanicodeNativeClient } from "./CanicodeNativeClient.ts";
import { verifyOrigin } from "./WgRouteGuard.ts";

const url = "http://peer.example:3773";
const verified = {
  allowed: true,
  transport: "wireguard" as const,
  interface: "wg-test",
  resolvedIp: "192.0.2.1",
  diagnostic: "fixture",
};

function verifyWith(route: Omit<typeof verified, "interface"> & { readonly interface?: string }) {
  return Effect.gen(function* () {
    const native = yield* CanicodeNativeClient;
    return yield* verifyOrigin(url).pipe(
      Effect.provideService(CanicodeNativeClient, {
        ...native,
        verifyPeerUrl: () => Effect.succeed(route),
      }),
    );
  }).pipe(Effect.provide(CanicodeNativeClient.layerDisabled));
}

it.effect("pins a verified WireGuard route to its resolved IP and interface", () =>
  Effect.gen(function* () {
    expect(yield* verifyWith(verified)).toEqual({
      url: "http://192.0.2.1:3773",
      wgInterface: "wg-test",
    });
  }),
);

it.effect("rejects a non-loopback plain HTTP peer without native verification", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(verifyOrigin(url));
    expect(error.message).toContain("could not be verified");
  }),
);

it.effect("rejects a positive CIDR-only result without a verified interface", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      verifyWith({
        allowed: true,
        transport: "wireguard",
        resolvedIp: "192.0.2.1",
        diagnostic: "fixture",
      }),
    );
    expect(error.message).toContain("could not be verified");
  }),
);
