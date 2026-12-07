import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ProcessRunner from "../processRunner.ts";

export const FleetixComputeHost = Schema.Literals(["atlas", "nomad"]);
export type FleetixComputeHost = typeof FleetixComputeHost.Type;

const isSupportedHost = (value: string): value is FleetixComputeHost =>
  value === "atlas" || value === "nomad";

const ComputeHostStatus = Schema.Struct({
  host: Schema.String,
  state: Schema.String,
  stale: Schema.Boolean,
  remainingHeadroomBytes: Schema.NullOr(Schema.Number),
  usableBudgetBytes: Schema.NullOr(Schema.Number),
  localSlots: Schema.NullOr(Schema.Number),
  occupiedSlots: Schema.NullOr(Schema.Number),
});
const ComputeAvailabilitySnapshot = Schema.Struct({
  epoch: Schema.String,
  revision: Schema.Number,
  recommendedHost: Schema.NullOr(Schema.String),
  hosts: Schema.Record(Schema.String, ComputeHostStatus),
});
export type ComputeAvailabilitySnapshot = typeof ComputeAvailabilitySnapshot.Type;

const ComputeClaim = Schema.Struct({
  id: Schema.NonEmptyString,
  host: FleetixComputeHost,
  holder: Schema.NonEmptyString,
  phase: Schema.optional(Schema.String),
  stage: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
});
export type FleetixActiveClaim = typeof ComputeClaim.Type;

const ReleaseResponse = Schema.Struct({
  outcome: Schema.String,
});

const reply = <S extends Schema.Top>(data: S) =>
  Schema.fromJsonString(
    Schema.Struct({ schemaVersion: Schema.Literal(1), ok: Schema.Literal(true), data }),
  );
const decodeStatus = Schema.decodeUnknownOption(reply(ComputeAvailabilitySnapshot));
const decodeClaim = Schema.decodeUnknownOption(reply(ComputeClaim));
const decodeRelease = Schema.decodeUnknownOption(reply(ReleaseResponse));

export interface FleetixPeerDescriptor {
  readonly environmentId: string;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}

export interface FleetixRankedEnvironment<P extends FleetixPeerDescriptor = FleetixPeerDescriptor> {
  readonly link: P;
  readonly host: FleetixComputeHost;
  readonly state: string;
  readonly remainingHeadroomBytes: number | null;
  readonly recommended: boolean;
}

const endpointPrefixes = ["c2-", "canicode-", "m3-"] as const;

// Match only Canix's service-endpoint prefixes (`<prefix><host>-<user/scope>`) so an unrelated
// host named `atlas.example.org` is never classified as Fleetix compute.
function hostFromUrl(url: string): FleetixComputeHost | undefined {
  const firstLabel = URL.parse(url)?.hostname.toLowerCase().split(".", 1)[0];
  if (firstLabel === undefined) return undefined;
  for (const prefix of endpointPrefixes) {
    if (!firstLabel.startsWith(prefix)) continue;
    const rest = firstLabel.slice(prefix.length);
    for (const host of FleetixComputeHost.literals) {
      if (rest.startsWith(`${host}-`) && rest.length > host.length + 1) return host;
    }
  }
  return undefined;
}

export type FleetixPeerHostResolution =
  | { readonly kind: "matched"; readonly host: FleetixComputeHost }
  | { readonly kind: "unmanaged" }
  | { readonly kind: "ambiguous"; readonly hosts: ReadonlyArray<FleetixComputeHost> };

/**
 * Bind a peer only by explicit environment ID mapping or Canix endpoint URLs,
 * never by a user-editable display label or generic first DNS label.
 */
export function resolveFleetixHostForPeer(
  peer: FleetixPeerDescriptor,
  hostMap: ReadonlyMap<string, FleetixComputeHost>,
): FleetixPeerHostResolution {
  const mapped = hostMap.get(peer.environmentId);
  if (mapped !== undefined) return { kind: "matched", host: mapped };
  const matches = new Set<FleetixComputeHost>();
  for (const url of peer.urls) {
    const host = hostFromUrl(url);
    if (host !== undefined) matches.add(host);
  }
  if (matches.size === 1) {
    return { kind: "matched", host: [...matches][0]! };
  }
  if (matches.size > 1) {
    return { kind: "ambiguous", hosts: [...matches].sort() };
  }
  return { kind: "unmanaged" };
}

export function rankLinkedEnvironments<P extends FleetixPeerDescriptor>(
  links: ReadonlyArray<P>,
  snapshot: ComputeAvailabilitySnapshot,
  hostMap: ReadonlyMap<string, FleetixComputeHost>,
): ReadonlyArray<FleetixRankedEnvironment<P>> {
  const ranked: Array<FleetixRankedEnvironment<P>> = [];
  for (const link of links) {
    const resolved = resolveFleetixHostForPeer(link, hostMap);
    if (resolved.kind !== "matched") continue;
    const target = resolved.host;
    const status = Object.hasOwn(snapshot.hosts, target) ? snapshot.hosts[target] : undefined;
    if (status === undefined || status.host !== target || status.stale || status.state === "saturated") {
      continue;
    }
    ranked.push({
      link,
      host: target,
      state: status.state,
      remainingHeadroomBytes: status.remainingHeadroomBytes,
      recommended: snapshot.recommendedHost === target,
    });
  }
  return ranked.sort(
    (a, b) =>
      Number(b.recommended) - Number(a.recommended) ||
      (b.remainingHeadroomBytes ?? -1) - (a.remainingHeadroomBytes ?? -1),
  );
}

export class FleetixPlacementBusyError extends Schema.TaggedError<FleetixPlacementBusyError>()(
  "FleetixPlacementBusyError",
  { targetHost: Schema.String, reason: Schema.String, message: Schema.String },
) {}

export interface FleetixClaimHandle {
  readonly claim: FleetixActiveClaim;
  readonly markRunning: () => Effect.Effect<void>;
  /** Mark the remote workload confirmed stopped so the scope finalizer releases cleanly. */
  readonly confirmStopped: () => void;
}

interface ClaimInput {
  readonly targetHost: FleetixComputeHost;
  readonly project?: string;
  readonly holder: string;
  readonly idempotencyKey: string;
}

export class FleetixPlacement extends Context.Service<
  FleetixPlacement,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly status: Effect.Effect<Option.Option<ComputeAvailabilitySnapshot>>;
    readonly resolveTargetHost: (
      peer: FleetixPeerDescriptor,
    ) => Effect.Effect<Option.Option<FleetixComputeHost>, FleetixPlacementBusyError>;
    readonly rankLinks: <P extends FleetixPeerDescriptor>(
      links: ReadonlyArray<P>,
    ) => Effect.Effect<ReadonlyArray<FleetixRankedEnvironment<P>>>;
    readonly acquireClaim: (
      input: ClaimInput,
    ) => Effect.Effect<Option.Option<FleetixClaimHandle>, FleetixPlacementBusyError, Scope.Scope>;
    readonly resumeClaim: (
      claim: FleetixActiveClaim,
    ) => Effect.Effect<Option.Option<FleetixClaimHandle>, never, Scope.Scope>;
    readonly releasePersistedClaim: (
      claim: FleetixActiveClaim,
      options: { readonly confirmedStopped: boolean },
    ) => Effect.Effect<void>;
  }
>()("t3/peer/FleetixPlacement") {}

const isReleasedOutcome = (outcome: string) => {
  const normalized = outcome.trim().toLowerCase().replaceAll("_", "");
  return normalized === "released" || normalized === "alreadyreleased";
};

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const env = yield* HostProcess.Environment;
  const flag = env.CANICODE_FLEETIX_PLACEMENT?.trim().toLowerCase();
  const enabled = flag === "1" || flag === "true";
  const command = env.CANICODE_FLEETIX_CANIX_BIN?.trim() || "canix";
  const rawTtl = env.CANICODE_FLEETIX_CLAIM_TTL_SECS?.trim();
  const ttl = rawTtl && /^\d+$/.test(rawTtl) ? Math.min(300, Math.max(30, Number(rawTtl))) : 90;
  const ttlSeconds = String(ttl);
  const period = Math.max(10, Math.floor(ttl / 3));
  const memory = env.CANICODE_FLEETIX_CLAIM_MEMORY?.trim();
  const hostMap = new Map<string, FleetixComputeHost>();
  for (const mapping of env.CANICODE_FLEETIX_HOST_MAP?.split(",") ?? []) {
    const [key, host, extra] = mapping.split("=").map((part) => part.trim());
    if (key && host && extra === undefined && isSupportedHost(host)) {
      hostMap.set(key, host);
    }
  }

  const run = Effect.fn("FleetixPlacement.run")(function* (
    args: ReadonlyArray<string>,
    timeout: "5 seconds" | "10 seconds" = "5 seconds",
  ) {
    const result = yield* runner.run({
      command,
      args: ["--output", "json", "host", "compute", ...args],
      timeout,
    });
    if (result.code !== 0 || result.timedOut) {
      return yield* Effect.fail(
        `canix compute ${args[0]} failed (exit ${result.code ?? "unknown"}).`,
      );
    }
    return result.stdout;
  });

  const status = Effect.gen(function* () {
    if (!enabled) return Option.none();
    const decoded = decodeStatus(yield* run(["status"]));
    if (Option.isNone(decoded)) return yield* Effect.fail("Invalid Fleetix status response.");
    return Option.some(decoded.value.data);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("fleetix-placement.status-failed", error).pipe(Effect.as(Option.none())),
    ),
  );

  const resolveTargetHost = Effect.fn("FleetixPlacement.resolveTargetHost")(function* (
    peer: FleetixPeerDescriptor,
  ) {
    if (!enabled) return Option.none();
    const resolved = resolveFleetixHostForPeer(peer, hostMap);
    if (resolved.kind === "matched") return Option.some(resolved.host);
    if (resolved.kind === "ambiguous") {
      return yield* new FleetixPlacementBusyError({
        targetHost: resolved.hosts.join(","),
        reason: "ambiguous_host",
        message: `Linked environment ${peer.environmentId} matches conflicting Fleetix hosts (${resolved.hosts.join(", ")}). Map it explicitly in CANICODE_FLEETIX_HOST_MAP.`,
      });
    }
    yield* Effect.logWarning("fleetix-placement.unresolved-peer", {
      environmentId: peer.environmentId,
      urls: peer.urls,
    });
    return Option.none();
  });

  const rankLinks = Effect.fn("FleetixPlacement.rankLinks")(function* <
    P extends FleetixPeerDescriptor,
  >(links: ReadonlyArray<P>) {
    if (!enabled || links.length === 0) return [] as ReadonlyArray<FleetixRankedEnvironment<P>>;
    const snapshot = yield* status;
    if (Option.isNone(snapshot)) return [] as ReadonlyArray<FleetixRankedEnvironment<P>>;
    return rankLinkedEnvironments(links, snapshot.value, hostMap);
  });

  // `canix host compute release` currently hardcodes `never_started: false`, so unstarted or
  // unconfirmed releases omit `--unit-confirmed-stopped` and enter Hub reconciliation honestly.
  const releaseClaim = Effect.fn("FleetixPlacement.release")(
    function* (claim: FleetixActiveClaim, confirmedStopped: boolean) {
      const output = yield* run(
        [
          "release",
          claim.id,
          "--holder",
          claim.holder,
          ...(confirmedStopped ? ["--unit-confirmed-stopped"] : []),
        ],
        "10 seconds",
      );
      const decoded = decodeRelease(output);
      if (Option.isNone(decoded)) {
        return yield* Effect.fail("Invalid Fleetix release response.");
      }
      if (confirmedStopped && !isReleasedOutcome(decoded.value.data.outcome)) {
        yield* Effect.logWarning("fleetix-placement.release-reconciling", {
          claimId: claim.id,
          host: claim.host,
          outcome: decoded.value.data.outcome,
        });
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const heartbeat = Effect.fn("FleetixPlacement.heartbeat")(
    function* (claim: FleetixActiveClaim, running: boolean) {
      const output = yield* run([
        "heartbeat",
        claim.id,
        "--holder",
        claim.holder,
        "--ttl-secs",
        ttlSeconds,
        ...(running ? ["--running"] : []),
      ]);
      if (Option.isNone(decodeClaim(output))) {
        return yield* Effect.fail("Invalid Fleetix heartbeat response.");
      }
      return true;
    },
    Effect.catch((error) =>
      Effect.logWarning("fleetix-placement.heartbeat-failed", error).pipe(Effect.as(false)),
    ),
  );

  interface ManagedClaimState {
    readonly claim: FleetixActiveClaim;
    readonly pulse: Fiber.Fiber<never>;
    readonly handle: FleetixClaimHandle;
    readonly isConfirmedStopped: () => boolean;
  }

  const startManagedClaim = Effect.fn("FleetixPlacement.startManagedClaim")(function* (
    claim: FleetixActiveClaim,
    options: { readonly initialRunning: boolean },
  ): Effect.fn.Return<ManagedClaimState> {
    let launchStarted = options.initialRunning;
    let runningConfirmed = options.initialRunning;
    let stopped = false;
    let closed = false;
    const pulse = yield* Effect.gen(function* () {
      if (options.initialRunning) {
        yield* heartbeat(claim, true);
      }
      return yield* Effect.sleep(`${period} seconds`).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const sentRunning = launchStarted;
            return heartbeat(claim, sentRunning).pipe(
              Effect.tap((ok) =>
                Effect.sync(() => {
                  if (ok && sentRunning) runningConfirmed = true;
                }),
              ),
            );
          }),
        ),
        Effect.forever,
      );
    }).pipe(Effect.interruptible, Effect.forkDetach);

    const markRunning = Effect.fn("FleetixPlacement.markRunning")(function* () {
      if (closed) return;
      launchStarted = true;
      const ok = yield* heartbeat(claim, true);
      if (ok) runningConfirmed = true;
    });

    const handle: FleetixClaimHandle = {
      claim,
      markRunning,
      confirmStopped: () => {
        stopped = true;
      },
    };
    return {
      claim,
      pulse,
      handle,
      isConfirmedStopped: () => {
        closed = true;
        return stopped && runningConfirmed;
      },
    };
  });

  const finalizeManagedClaim = (state: ManagedClaimState) =>
    Fiber.interrupt(state.pulse).pipe(
      Effect.andThen(Effect.suspend(() => releaseClaim(state.claim, state.isConfirmedStopped()))),
    );

  const acquireClaim = Effect.fn("FleetixPlacement.acquireClaim")(function* (input: ClaimInput) {
    if (!enabled) return Option.none();
    const { targetHost } = input;
    const busy = (reason: string) =>
      new FleetixPlacementBusyError({
        targetHost,
        reason,
        message: `Fleetix did not grant compute on ${targetHost}: ${reason}`,
      });
    // Acquire runs uninterruptibly inside acquireRelease so any granted Hub claim is always
    // paired with its scope finalizer even if the caller is interrupted mid-claim.
    const state = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const stdout = yield* run([
          "claim",
          "--ttl-secs",
          ttlSeconds,
          "--holder",
          input.holder,
          "--idempotency-key",
          input.idempotencyKey,
          ...(input.project === undefined ? [] : ["--project", input.project]),
          ...(memory ? ["--memory", memory] : []),
          targetHost === "nomad" ? "--nomad-only" : "--local-only",
        ]).pipe(
          Effect.mapError((error) => busy(typeof error === "string" ? error : error.message)),
        );
        const decoded = decodeClaim(stdout);
        if (Option.isNone(decoded)) return yield* busy("Invalid Fleetix claim response.");
        const claim = decoded.value.data;
        if (claim.host !== targetHost) {
          yield* releaseClaim(claim, false);
          return yield* busy(`Hub granted ${claim.host} instead.`);
        }
        return yield* startManagedClaim(claim, { initialRunning: false });
      }),
      finalizeManagedClaim,
    );
    return Option.some(state.handle);
  });

  const resumeClaim = Effect.fn("FleetixPlacement.resumeClaim")(function* (
    claim: FleetixActiveClaim,
  ) {
    if (!enabled) return Option.none();
    const state = yield* Effect.acquireRelease(
      startManagedClaim(claim, { initialRunning: true }),
      finalizeManagedClaim,
    );
    return Option.some(state.handle);
  });

  const releasePersistedClaim = Effect.fn("FleetixPlacement.releasePersistedClaim")(function* (
    claim: FleetixActiveClaim,
    options: { readonly confirmedStopped: boolean },
  ) {
    if (!enabled) return;
    yield* releaseClaim(claim, options.confirmedStopped);
  });

  return FleetixPlacement.of({
    enabled: Effect.succeed(enabled),
    status,
    resolveTargetHost,
    rankLinks,
    acquireClaim,
    resumeClaim,
    releasePersistedClaim,
  });
});

export const layer = Layer.effect(FleetixPlacement, make);
