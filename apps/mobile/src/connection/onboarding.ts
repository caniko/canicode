import {
  BearerConnectionProfile,
  BearerConnectionRegistration,
  ConnectionOnboarding,
  EnvironmentRegistry,
} from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

interface PairingInput {
  readonly pairingUrl: string;
  readonly expectedEnvironmentId?: EnvironmentId | undefined;
  readonly network?: "wireguard" | undefined;
}

export const connectPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:connect-pairing-url",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    // The same link used for another machine needs its own expected-machine check.
    key: (input: PairingInput) =>
      JSON.stringify([
        input.pairingUrl,
        input.expectedEnvironmentId ?? null,
        input.network ?? null,
      ]),
  },
  execute: (input: PairingInput) =>
    input.network === undefined
      ? ConnectionOnboarding.ConnectionOnboarding.pipe(
          Effect.flatMap((onboarding) => onboarding.registerPairing(input)),
        )
      : Effect.gen(function* () {
          const paired = yield* ConnectionOnboarding.preparePairingRegistration({
            pairingUrl: input.pairingUrl,
            ...(input.expectedEnvironmentId === undefined
              ? {}
              : {
                  expectedEnvironmentId: input.expectedEnvironmentId,
                }),
          });
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const registration = new BearerConnectionRegistration({
            ...paired,
            profile: new BearerConnectionProfile({ ...paired.profile, network: "wireguard" }),
          });
          const { environmentId } = registration.target;
          if (
            yield* registry.register(registration, {
              knownAddressOnly: input.expectedEnvironmentId === undefined,
            })
          ) {
            yield* registry.setCompatibility(environmentId, null);
            yield* registry
              .setEnabled(environmentId, true)
              .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
          }
          return environmentId;
        }),
});

export const updateBearerConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:update-bearer",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
  },
  execute: (input: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly httpBaseUrl: string;
  }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.reaches(input)),
    ),
});
