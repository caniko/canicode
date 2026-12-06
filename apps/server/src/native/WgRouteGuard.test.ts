import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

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
  return Effect.runPromise(
    Effect.gen(function* () {
      const native = yield* CanicodeNativeClient;
      return yield* verifyOrigin(url).pipe(
        Effect.provideService(CanicodeNativeClient, {
          ...native,
          verifyPeerUrl: () => Effect.succeed(route),
        }),
      );
    }).pipe(Effect.provide(CanicodeNativeClient.layerDisabled)),
  );
}

it("pins a verified WireGuard route to its resolved IP and interface", async () => {
  await expect(verifyWith(verified)).resolves.toEqual({
    url: "http://192.0.2.1:3773",
    wgInterface: "wg-test",
  });
});

it("rejects a non-loopback plain HTTP peer without native verification", async () => {
  await expect(Effect.runPromise(verifyOrigin(url))).rejects.toThrow("could not be verified");
});

it("rejects a positive CIDR-only result without a verified interface", async () => {
  await expect(
    verifyWith({
      allowed: true,
      transport: "wireguard",
      resolvedIp: "192.0.2.1",
      diagnostic: "fixture",
    }),
  ).rejects.toThrow("could not be verified");
});
