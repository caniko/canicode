import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ProcessRunner from "../processRunner.ts";

const hostToken = /^[a-z0-9][a-z0-9-]*$/;
const HostToken = Schema.String.check(Schema.isPattern(hostToken));
const ComputeHostStatus = Schema.Struct({
  host: HostToken,
  state: Schema.String,
  stale: Schema.Boolean,
  remainingHeadroomBytes: Schema.Number,
  usableBudgetBytes: Schema.Number,
  localSlots: Schema.NullOr(Schema.Number),
  occupiedSlots: Schema.NullOr(Schema.Number),
});
const ComputeAvailabilitySnapshot = Schema.Struct({
  epoch: Schema.String,
  revision: Schema.Number,
  recommendedHost: Schema.NullOr(HostToken),
  hosts: Schema.Record(HostToken, ComputeHostStatus),
});
type ComputeAvailabilitySnapshot = typeof ComputeAvailabilitySnapshot.Type;

const ComputeClaim = Schema.Struct({
  id: Schema.NonEmptyString,
  host: HostToken,
  holder: Schema.NonEmptyString,
  phase: Schema.optional(Schema.String),
  stage: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
});
export type FleetixActiveClaim = typeof ComputeClaim.Type;

const reply = <S extends Schema.Top>(data: S) =>
  Schema.fromJsonString(
    Schema.Struct({ schemaVersion: Schema.Literal(1), ok: Schema.Literal(true), data }),
  );
const decodeStatus = Schema.decodeUnknownOption(reply(ComputeAvailabilitySnapshot));
const decodeClaim = Schema.decodeUnknownOption(reply(ComputeClaim));
const decodeSuccess = Schema.decodeUnknownOption(reply(Schema.Unknown));

interface Peer {
  readonly environmentId: string;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}

const normalizeLabel = (label: string) => label.trim().toLowerCase();
const mappedHost = (peer: Peer, map: ReadonlyMap<string, string>) => {
  for (const key of [peer.environmentId, normalizeLabel(peer.label)]) {
    const host = map.get(key);
    if (host !== undefined && hostToken.test(host)) return host;
  }
  return undefined;
};

export function resolveFleetixHostForPeer(
  peer: Peer,
  knownHosts: ReadonlyArray<string>,
  hostMap: ReadonlyMap<string, string>,
): string | undefined {
  const mapped = mappedHost(peer, hostMap);
  if (mapped !== undefined) return mapped;
  const label = normalizeLabel(peer.label);
  if (hostToken.test(label) && knownHosts.includes(label)) return label;
  for (const url of peer.urls) {
    const hostname = URL.parse(url)?.hostname.split(".", 1)[0];
    if (hostname === undefined) continue;
    if (hostToken.test(hostname) && knownHosts.includes(hostname)) return hostname;
    const prefix = hostname.startsWith("canicode-") ? "canicode-" : "m3-";
    if (!hostname.startsWith(prefix)) continue;
    const serviceHost = hostname.slice(prefix.length);
    let match: string | undefined;
    for (const host of knownHosts) {
      if (
        hostToken.test(host) &&
        (serviceHost === host || serviceHost.startsWith(host + "-")) &&
        host.length > (match?.length ?? 0)
      ) {
        match = host;
      }
    }
    if (match !== undefined) return match;
  }
  return undefined;
}

export function rankLinkedEnvironments<P extends Peer>(
  links: ReadonlyArray<P>,
  snapshot: ComputeAvailabilitySnapshot,
  hostMap: ReadonlyMap<string, string>,
) {
  const knownHosts = Object.keys(snapshot.hosts);
  return links
    .flatMap((link) => {
      const target = resolveFleetixHostForPeer(link, knownHosts, hostMap);
      const host =
        target === undefined || !Object.hasOwn(snapshot.hosts, target)
          ? undefined
          : snapshot.hosts[target];
      return host === undefined || host.host !== target || host.stale || host.state === "saturated"
        ? []
        : [{ link, host, recommended: snapshot.recommendedHost === host.host }];
    })
    .sort(
      (a, b) =>
        Number(b.recommended) - Number(a.recommended) ||
        b.host.remainingHeadroomBytes - a.host.remainingHeadroomBytes,
    );
}

export class FleetixPlacementBusyError extends Schema.TaggedError<FleetixPlacementBusyError>()(
  "FleetixPlacementBusyError",
  { targetHost: Schema.String, reason: Schema.String, message: Schema.String },
) {}

interface ClaimInput {
  readonly targetHost: string;
  readonly project?: string;
  readonly holder: string;
  readonly idempotencyKey: string;
}

export class FleetixPlacement extends Context.Service<
  FleetixPlacement,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly status: Effect.Effect<Option.Option<ComputeAvailabilitySnapshot>>;
    readonly resolveTargetHost: (peer: Peer) => Effect.Effect<string | undefined>;
    readonly acquireClaim: (
      input: ClaimInput,
    ) => Effect.Effect<Option.Option<FleetixActiveClaim>, FleetixPlacementBusyError, Scope.Scope>;
  }
>()("t3/peer/FleetixPlacement") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const env = yield* HostProcess.Environment;
  const flag = env.CANICODE_FLEETIX_PLACEMENT?.trim().toLowerCase();
  const enabled = flag === "1" || flag === "true";
  const command = env.CANICODE_FLEETIX_CANIX_BIN?.trim() || "canix";
  const rawTtl = env.CANICODE_FLEETIX_CLAIM_TTL_SECS?.trim();
  const ttl = rawTtl && /^\d+$/.test(rawTtl) ? Math.min(300, Math.max(30, Number(rawTtl))) : 90;
  const ttlSeconds = String(ttl);
  const memory = env.CANICODE_FLEETIX_CLAIM_MEMORY?.trim();
  const hostMap = new Map<string, string>();
  for (const mapping of env.CANICODE_FLEETIX_HOST_MAP?.split(",") ?? []) {
    const [key, host, extra] = mapping.split("=").map((part) => part.trim());
    if (key && host && extra === undefined && hostToken.test(host)) {
      hostMap.set(key, host);
      hostMap.set(normalizeLabel(key), host);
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

  const resolveTargetHost = Effect.fn("FleetixPlacement.resolveTargetHost")(function* (peer: Peer) {
    if (!enabled) return undefined;
    const explicit = mappedHost(peer, hostMap);
    if (explicit !== undefined) return explicit;
    const snapshot = yield* status;
    return Option.isNone(snapshot)
      ? undefined
      : resolveFleetixHostForPeer(peer, Object.keys(snapshot.value.hosts), hostMap);
  });

  const release = Effect.fn("FleetixPlacement.release")(
    function* (claim: FleetixActiveClaim) {
      const output = yield* run(
        ["release", claim.id, "--holder", claim.holder, "--unit-confirmed-stopped"],
        "10 seconds",
      );
      if (Option.isNone(decodeSuccess(output)))
        return yield* Effect.fail("Invalid Fleetix release response.");
    },
    Effect.ignoreCause({ log: true }),
  );

  const heartbeat = Effect.fn("FleetixPlacement.heartbeat")(
    function* (claim: FleetixActiveClaim) {
      const output = yield* run([
        "heartbeat",
        claim.id,
        "--holder",
        claim.holder,
        "--ttl-secs",
        ttlSeconds,
        "--running",
      ]);
      if (Option.isNone(decodeClaim(output)))
        return yield* Effect.fail("Invalid Fleetix heartbeat response.");
    },
    Effect.catch((error) => Effect.logWarning("fleetix-placement.heartbeat-failed", error)),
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
    if (!hostToken.test(targetHost)) return yield* busy("Invalid Fleetix host.");
    const { claim } = yield* Effect.acquireRelease(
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
          ...(targetHost === "nomad"
            ? ["--nomad-only"]
            : targetHost === "atlas"
              ? ["--local-only"]
              : ["--prefer", targetHost]),
        ]).pipe(
          Effect.mapError((error) => busy(typeof error === "string" ? error : error.message)),
        );
        const decoded = decodeClaim(stdout);
        if (Option.isNone(decoded)) return yield* busy("Invalid Fleetix claim response.");
        const claim = decoded.value.data;
        if (claim.host !== targetHost) {
          yield* release(claim);
          return yield* busy(`Hub granted ${claim.host} instead.`);
        }
        const period = Math.max(10, Math.floor(ttl / 3));
        const pulse = yield* Effect.sleep(`${period} seconds`).pipe(
          Effect.andThen(heartbeat(claim)),
          Effect.forever,
          Effect.interruptible,
          Effect.forkDetach,
        );
        return { claim, pulse };
      }),
      ({ claim, pulse }) => Fiber.interrupt(pulse).pipe(Effect.andThen(release(claim))),
    );
    return Option.some(claim);
  });

  return FleetixPlacement.of({
    enabled: Effect.succeed(enabled),
    status,
    resolveTargetHost,
    acquireClaim,
  });
});

export const layer = Layer.effect(FleetixPlacement, make);
