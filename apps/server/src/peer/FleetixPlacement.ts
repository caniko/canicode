import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import { readJson, restoreTaskOnlyFleetixClaims } from "../persistence/ThreadRetention.ts";

export const FleetixComputeHost = Schema.Literals(["atlas", "nomad"]);
export type FleetixComputeHost = typeof FleetixComputeHost.Type;

const isSupportedHost = (value: string): value is FleetixComputeHost =>
  value === "atlas" || value === "nomad";
const projectSlugPattern = /^[a-z0-9][a-z0-9-]*$/;

const ComputeHostStatus = Schema.Struct({
  host: Schema.String,
  state: Schema.String,
  stale: Schema.Boolean,
  remainingHeadroomBytes: Schema.NullOr(Schema.Number),
  projects: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const ComputeAvailabilitySnapshot = Schema.Struct({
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
  outcome: Schema.Literals(["released", "reconciling"]),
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

export interface FleetixProjectDescriptor {
  readonly id: string;
  readonly title?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly repositoryKey?: string | undefined;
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

function basenameOf(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  const trimmed = rawPath.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  const last = parts.at(-1)?.trim();
  return last && last.length > 0 ? last : undefined;
}

function repoTailOf(repositoryKey: string | undefined): string | undefined {
  if (!repositoryKey) return undefined;
  const last = repositoryKey
    .split("/")
    .at(-1)
    ?.replace(/\.git$/i, "")
    .trim();
  return last && last.length > 0 ? last : undefined;
}

export function resolveFleetixProjectKey(
  targetHost: FleetixComputeHost,
  project: FleetixProjectDescriptor,
  hostProjects: Readonly<Record<string, unknown>> | undefined,
  projectMap: ReadonlyMap<string, string>,
):
  | { readonly ok: true; readonly project: string | undefined }
  | { readonly ok: false; readonly reason: string } {
  const folder = basenameOf(project.workspaceRoot);
  const repoTail = repoTailOf(project.repositoryKey);
  const normalizedTitle = project.title?.trim().toLowerCase();

  let explicit: string | undefined;
  for (const key of [project.id, project.repositoryKey, folder, project.title]) {
    if (!key) continue;
    const hit = projectMap.get(key) ?? projectMap.get(key.trim().toLowerCase());
    if (hit !== undefined && projectSlugPattern.test(hit)) {
      explicit = hit;
      break;
    }
  }

  const slugCandidates = [folder?.toLowerCase(), repoTail?.toLowerCase(), normalizedTitle].filter(
    (value): value is string => value !== undefined && projectSlugPattern.test(value),
  );

  if (targetHost === "atlas") {
    return { ok: true, project: explicit ?? slugCandidates[0] };
  }

  // Nomad admits AdjacentRun only for projects declaring a `canix-adjacent-<project>.slice` capability.
  if (explicit !== undefined) {
    if (hostProjects !== undefined && !Object.hasOwn(hostProjects, explicit)) {
      return {
        ok: false,
        reason: `Mapped Fleetix project "${explicit}" is not configured on nomad (available: ${Object.keys(hostProjects).sort().join(", ") || "none"}).`,
      };
    }
    return { ok: true, project: explicit };
  }
  if (hostProjects !== undefined) {
    for (const candidate of slugCandidates) {
      if (Object.hasOwn(hostProjects, candidate)) {
        return { ok: true, project: candidate };
      }
    }
    return {
      ok: false,
      reason: `Project "${project.title ?? project.id}" does not match any Fleetix adjacent project on nomad (available: ${Object.keys(hostProjects).sort().join(", ") || "none"}). Set CANICODE_FLEETIX_PROJECT_MAP to map it.`,
    };
  }
  return {
    ok: false,
    reason: `Unable to verify Fleetix adjacent project capability on nomad for "${project.title ?? project.id}" because Hub status is unavailable and no CANICODE_FLEETIX_PROJECT_MAP entry matches it.`,
  };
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
    // Fleetix admits only fresh `free` hosts (`busy`, `saturated`, `detached`, `unknown` do not qualify).
    if (status === undefined || status.host !== target || status.stale || status.state !== "free") {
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

export class FleetixUnmappedProjectError extends Schema.TaggedError<FleetixUnmappedProjectError>()(
  "FleetixUnmappedProjectError",
  { targetHost: Schema.String, projectId: Schema.String, message: Schema.String },
) {}

export interface FleetixClaimHandle {
  readonly claim: FleetixActiveClaim;
  readonly markRunning: () => Effect.Effect<void>;
  /** Mark this live claim persisted so coordinator shutdown stops heartbeats without fencing it. */
  readonly markPersisted: () => void;
  /** Drop local pulse ownership without releasing the Hub claim (used on idempotent replay). */
  readonly detach: () => void;
  /** Mark the remote workload confirmed stopped so the scope finalizer releases cleanly. */
  readonly confirmStopped: () => void;
}

interface ClaimInput {
  readonly targetHost: FleetixComputeHost;
  readonly parentThreadId: string;
  readonly project?: string | undefined;
  readonly holder: string;
  readonly idempotencyKey: string;
}

interface PersistedClaimRelease {
  readonly parentThreadId: string;
  readonly confirmedStopped: boolean;
  readonly generation?: { readonly taskId: string; readonly stopCount: number };
}

export class FleetixPlacement extends Context.Service<
  FleetixPlacement,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly resolveTargetHost: (
      peer: FleetixPeerDescriptor,
    ) => Effect.Effect<Option.Option<FleetixComputeHost>, FleetixPlacementBusyError>;
    readonly resolveProjectKey: (
      targetHost: FleetixComputeHost,
      project: FleetixProjectDescriptor,
    ) => Effect.Effect<string | undefined, FleetixUnmappedProjectError>;
    readonly rankLinks: <P extends FleetixPeerDescriptor>(
      links: ReadonlyArray<P>,
    ) => Effect.Effect<ReadonlyArray<FleetixRankedEnvironment<P>>>;
    readonly acquireClaim: (
      input: ClaimInput,
    ) => Effect.Effect<Option.Option<FleetixClaimHandle>, FleetixPlacementBusyError, Scope.Scope>;
    readonly resumeClaim: (
      claim: FleetixActiveClaim,
    ) => Effect.Effect<Option.Option<FleetixClaimHandle>, never, Scope.Scope>;
    readonly releasePersistedClaim: <E = never>(
      claim: FleetixActiveClaim,
      options: PersistedClaimRelease,
      clearTask?: Effect.Effect<void, E>,
    ) => Effect.Effect<boolean, E>;
  }
>()("t3/peer/FleetixPlacement") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const env = yield* HostProcess.Environment;
  const sql = yield* SqlClient.SqlClient;
  const serviceScope = yield* Scope.Scope;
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
  const projectMap = new Map<string, string>();
  for (const mapping of env.CANICODE_FLEETIX_PROJECT_MAP?.split(",") ?? []) {
    const [key, projectKey, extra] = mapping.split("=").map((part) => part.trim());
    if (key && projectKey && extra === undefined && projectSlugPattern.test(projectKey)) {
      projectMap.set(key, projectKey);
      projectMap.set(key.toLowerCase(), projectKey);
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

  const fetchStatus = Effect.gen(function* () {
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

  const resolveProjectKey = Effect.fn("FleetixPlacement.resolveProjectKey")(function* (
    targetHost: FleetixComputeHost,
    project: FleetixProjectDescriptor,
  ) {
    if (!enabled) return undefined;
    const hostProjects =
      targetHost === "nomad"
        ? Option.getOrUndefined(yield* fetchStatus)?.hosts.nomad?.projects
        : undefined;
    const resolved = resolveFleetixProjectKey(targetHost, project, hostProjects, projectMap);
    if (resolved.ok) return resolved.project;
    return yield* new FleetixUnmappedProjectError({
      targetHost,
      projectId: project.id,
      message: resolved.reason,
    });
  });

  const rankLinks = Effect.fn("FleetixPlacement.rankLinks")(function* <
    P extends FleetixPeerDescriptor,
  >(links: ReadonlyArray<P>) {
    if (!enabled || links.length === 0) return [] as ReadonlyArray<FleetixRankedEnvironment<P>>;
    const snapshot = yield* fetchStatus;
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
      if (confirmedStopped && decoded.value.data.outcome === "reconciling") {
        yield* Effect.logWarning("fleetix-placement.release-reconciling", {
          claimId: claim.id,
          host: claim.host,
          outcome: decoded.value.data.outcome,
        });
      }
      return true;
    },
    Effect.catch((error) =>
      Effect.logWarning("fleetix-placement.release-failed", error).pipe(Effect.as(false)),
    ),
  );

  const recovering = new Set<string>();
  const admissions = new Map<string, number>();
  const releasing = new Set<string>();
  const releaseProgress = new Map<string, "attempted" | "acknowledged" | "journal-acknowledged">();
  const releasedDuringGrant = new Set<string>();
  let pendingGrants = 0;

  const deleteReleasedClaim = Effect.fn("FleetixPlacement.deleteReleasedClaim")(function* (
    id: string,
  ) {
    const deleted = yield* sql`DELETE FROM fleetix_claim_journal WHERE claim_id = ${id}`.pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("fleetix-placement.release-journal-failed", cause).pipe(Effect.as(false)),
      ),
    );
    if (!deleted) return false;
    // Hub may already have returned this ID to an overlapping admission.
    if (pendingGrants > 0) releasedDuringGrant.add(id);
    releaseProgress.delete(id);
    return true;
  });

  const acknowledgeRelease = Effect.fn("FleetixPlacement.acknowledgeRelease")(function* (
    claim: FleetixActiveClaim,
    parentThreadId: string,
    confirmedStopped: boolean,
    isCurrent?: Effect.Effect<boolean>,
  ) {
    const progress = releaseProgress.get(claim.id);
    if (progress === "journal-acknowledged") return true;
    if (progress !== "acknowledged") {
      // An orphan retry has no task generation to validate.
      const journalProof = Number(isCurrent === undefined && confirmedStopped);
      const saved = yield* sql`
        INSERT INTO fleetix_claim_journal
          (claim_id, parent_thread_id, host, holder, confirmed_stopped, release_attempted)
        VALUES (${claim.id}, ${parentThreadId}, ${claim.host}, ${claim.holder}, ${journalProof}, 1)
        ON CONFLICT(claim_id) DO UPDATE SET
          confirmed_stopped = excluded.confirmed_stopped, release_attempted = 1
      `.pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("fleetix-placement.release-intent-write-failed", cause).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (!saved) return false;
      releaseProgress.set(claim.id, "attempted");
      if (isCurrent !== undefined && !(yield* isCurrent)) return false;
      if (!(yield* releaseClaim(claim, confirmedStopped))) return false;
      releaseProgress.set(claim.id, "acknowledged");
    }
    const saved = yield* sql<{ readonly claim_id: string }>`
      UPDATE fleetix_claim_journal SET hub_acknowledged = 1 WHERE claim_id = ${claim.id}
      RETURNING claim_id
    `.pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.catch((cause) =>
        Effect.logWarning("fleetix-placement.release-ack-write-failed", cause).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (saved) releaseProgress.set(claim.id, "journal-acknowledged");
    return saved;
  });

  const releaseJournaledClaim = Effect.fn("FleetixPlacement.releaseJournaledClaim")(function* <
    E = never,
  >(
    claim: FleetixActiveClaim,
    parentThreadId: string,
    confirmedStopped: boolean,
    clearTask?: Effect.Effect<void, E>,
    isCurrent?: Effect.Effect<boolean>,
  ) {
    if (!(yield* acknowledgeRelease(claim, parentThreadId, confirmedStopped, isCurrent))) {
      return false;
    }
    if (clearTask !== undefined) yield* clearTask;
    if (yield* deleteReleasedClaim(claim.id)) return true;
    if (clearTask === undefined) return false;
    // Once the task row is clear, its follower can no longer retry journal cleanup.
    yield* recoverOrphan(claim.id, deleteReleasedClaim(claim.id), true);
    return true;
  });

  const ownedByTask = (parentThreadId: Statement.Fragment, claimId: Statement.Fragment) => sql`
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_subagents AS task
      WHERE task.thread_id = ${parentThreadId}
        AND ${readJson(sql, "task.payload_json", "$.remoteChild.fleetixClaim.id")} = ${claimId}
    )`;

  const withClaimRelease = <E>(id: string, release: Effect.Effect<boolean, E>) =>
    Effect.suspend(() => {
      if (admissions.has(id) || releasing.has(id) || recovering.has(id))
        return Effect.succeed(false);
      releasing.add(id);
      return release.pipe(Effect.ensuring(Effect.sync(() => releasing.delete(id))));
    }).pipe(Effect.uninterruptible);

  const recoverOrphan = (id: string, attempt: Effect.Effect<boolean>, delayFirst = false) =>
    Effect.suspend(() => {
      if (recovering.has(id)) return Effect.void;
      recovering.add(id);
      const release = attempt.pipe(
        Effect.repeat({ schedule: Schedule.spaced("5 seconds"), while: (ack) => !ack }),
        Effect.tap(() => Effect.sync(() => recovering.delete(id))),
      );
      return forkParked(
        (delayFirst ? Effect.sleep("5 seconds").pipe(Effect.andThen(release)) : release).pipe(
          Effect.interruptible,
        ),
      ).pipe(Scope.provide(serviceScope));
    });

  if (enabled) {
    // Restore fences before serving admissions; only the owning follower may clear its task claim.
    yield* restoreTaskOnlyFleetixClaims(sql);
    const pending = yield* sql<
      FleetixActiveClaim & {
        readonly parentThreadId: string;
        readonly confirmedStopped: number;
        readonly hubAcknowledged: number;
        readonly releaseAttempted: number;
        readonly owned: number;
      }
    >`
      SELECT claim_id AS id, host, holder, confirmed_stopped AS "confirmedStopped",
        parent_thread_id AS "parentThreadId", hub_acknowledged AS "hubAcknowledged",
        release_attempted AS "releaseAttempted",
        ${ownedByTask(sql`journal.parent_thread_id`, sql`journal.claim_id`)} AS owned
      FROM fleetix_claim_journal AS journal
    `;
    for (const claim of pending) {
      if (claim.hubAcknowledged === 1) releaseProgress.set(claim.id, "journal-acknowledged");
      else if (claim.releaseAttempted === 1) releaseProgress.set(claim.id, "attempted");
    }
    // Owned releases are retried by their follower with the current Stop generation.
    for (const claim of pending) {
      const confirmed = claim.confirmedStopped === 1;
      if (claim.owned === 0) {
        yield* recoverOrphan(
          claim.id,
          releaseJournaledClaim(claim, claim.parentThreadId, confirmed),
        );
      }
    }
  }

  const terminalHeartbeatRejection =
    /\b(claim_?fenced|claim_?not_?found|claim_?expired|already_?released)\b|\bclaim\s+(?:was\s+|is\s+)?(?:fenced|not found|expired|already released)\b/i;

  const heartbeat = Effect.fn("FleetixPlacement.heartbeat")(
    function* (claim: FleetixActiveClaim, running: boolean) {
      const result = yield* runner.run({
        command,
        args: [
          "--output",
          "json",
          "host",
          "compute",
          "heartbeat",
          claim.id,
          "--holder",
          claim.holder,
          "--ttl-secs",
          ttlSeconds,
          ...(running ? ["--running"] : []),
        ],
        timeout: "5 seconds",
      });
      if (result.code === 0 && !result.timedOut && Option.isSome(decodeClaim(result.stdout))) {
        return "ok" as const;
      }
      const detail = `${result.stderr}\n${result.stdout}`.trim();
      const outcome =
        !result.timedOut && terminalHeartbeatRejection.test(detail)
          ? ("lost" as const)
          : ("transient" as const);
      yield* Effect.logWarning("fleetix-placement.heartbeat-failed", {
        claimId: claim.id,
        host: claim.host,
        code: result.code,
        timedOut: result.timedOut,
        outcome,
      });
      return outcome;
    },
    Effect.catch((error) =>
      Effect.logWarning("fleetix-placement.heartbeat-failed", error).pipe(
        Effect.as("transient" as const),
      ),
    ),
  );

  interface ManagedClaimState {
    readonly claim: FleetixActiveClaim;
    readonly pulse: Fiber.Fiber<never>;
    readonly handle: FleetixClaimHandle;
    readonly finalizeAction: () => "handoff" | "release-confirmed" | "release-unconfirmed";
  }

  const startManagedClaim = Effect.fn("FleetixPlacement.startManagedClaim")(function* (
    claim: FleetixActiveClaim,
    options: {
      readonly initialRunning: boolean;
      readonly initialRunningConfirmed: boolean;
      readonly initialPersisted: boolean;
    },
  ): Effect.fn.Return<ManagedClaimState> {
    let launchStarted = options.initialRunning;
    let runningConfirmed = options.initialRunningConfirmed;
    let persisted = options.initialPersisted;
    let detached = false;
    let stopped = false;
    let closed = false;
    const pulse = yield* Effect.sleep(`${period} seconds`).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const sentRunning = launchStarted;
          return heartbeat(claim, sentRunning).pipe(
            Effect.tap((outcome) =>
              Effect.sync(() => {
                if (outcome === "ok" && sentRunning) runningConfirmed = true;
              }),
            ),
          );
        }),
      ),
      Effect.forever,
      Effect.interruptible,
      Effect.forkDetach,
    );

    const markRunning = Effect.fn("FleetixPlacement.markRunning")(function* () {
      if (closed) return;
      launchStarted = true;
      const outcome = yield* heartbeat(claim, true);
      if (outcome === "ok") runningConfirmed = true;
    });

    const handle: FleetixClaimHandle = {
      claim,
      markRunning,
      markPersisted: () => {
        persisted = true;
      },
      detach: () => {
        detached = true;
      },
      confirmStopped: () => {
        stopped = true;
      },
    };
    return {
      claim,
      pulse,
      handle,
      finalizeAction: () => {
        closed = true;
        // The task row owns release once persisted, even on a clean scope exit.
        if (detached || persisted) return "handoff";
        if (stopped) {
          return runningConfirmed ? "release-confirmed" : "release-unconfirmed";
        }
        return "release-unconfirmed";
      },
    };
  });

  const releaseOrphan = (
    claim: FleetixActiveClaim,
    parentThreadId: string,
    confirmedStopped: boolean,
  ) =>
    Effect.suspend(() => {
      const attempt = Effect.gen(function* () {
        const ownerThread = sql`COALESCE(
          (SELECT parent_thread_id FROM fleetix_claim_journal WHERE claim_id = ${claim.id}),
          ${parentThreadId}
        )`;
        const owned = yield* sql`SELECT 1 WHERE ${ownedByTask(ownerThread, sql`${claim.id}`)}`;
        if (owned.length > 0) return true;
        return yield* releaseJournaledClaim(claim, parentThreadId, confirmedStopped);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("fleetix-placement.orphan-check-failed", cause).pipe(Effect.as(false)),
        ),
      );
      return withClaimRelease(
        claim.id,
        attempt.pipe(
          Effect.tap((done) => (done ? Effect.void : recoverOrphan(claim.id, attempt, true))),
        ),
      ).pipe(Effect.asVoid);
    });

  const endAdmission = (id: string) => {
    const remaining = (admissions.get(id) ?? 1) - 1;
    if (remaining === 0) admissions.delete(id);
    else admissions.set(id, remaining);
  };

  const finalizeManagedClaim = (state: ManagedClaimState, parentThreadId?: string) =>
    Fiber.interrupt(state.pulse).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (parentThreadId !== undefined) endAdmission(state.claim.id);
          const action = state.finalizeAction();
          return action === "handoff" || parentThreadId === undefined
            ? Effect.void
            : releaseOrphan(state.claim, parentThreadId, action === "release-confirmed");
        }),
      ),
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
        const claim = yield* Effect.gen(function* () {
          pendingGrants++;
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
          if (
            recovering.has(claim.id) ||
            releasing.has(claim.id) ||
            releaseProgress.has(claim.id) ||
            releasedDuringGrant.has(claim.id)
          ) {
            return yield* busy("Hub is still reconciling this claim.");
          }
          admissions.set(claim.id, (admissions.get(claim.id) ?? 0) + 1);
          return claim;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (--pendingGrants === 0) releasedDuringGrant.clear();
            }),
          ),
        );
        return yield* Effect.gen(function* () {
          yield* sql`
            INSERT INTO fleetix_claim_journal (claim_id, parent_thread_id, host, holder)
            VALUES (${claim.id}, ${input.parentThreadId}, ${claim.host}, ${claim.holder})
            ON CONFLICT(claim_id) DO NOTHING
          `.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("fleetix-placement.admission-journal-failed", cause),
            ),
            Effect.mapError(() => busy("Unable to record the granted Fleetix claim.")),
          );
          if (claim.host !== targetHost) return yield* busy(`Hub granted ${claim.host} instead.`);
          return yield* startManagedClaim(claim, {
            initialRunning: false,
            initialRunningConfirmed: false,
            initialPersisted: false,
          });
        }).pipe(
          Effect.onExit((exit) => {
            if (exit._tag === "Success") return Effect.void;
            endAdmission(claim.id);
            return releaseOrphan(claim, input.parentThreadId, false);
          }),
        );
      }),
      (state) => finalizeManagedClaim(state, input.parentThreadId),
    );
    return Option.some(state.handle);
  });

  const resumeClaim = Effect.fn("FleetixPlacement.resumeClaim")(function* (
    claim: FleetixActiveClaim,
  ) {
    if (!enabled || releaseProgress.has(claim.id)) return Option.none();
    const initial = yield* heartbeat(claim, true);
    if (initial === "lost") {
      yield* Effect.logWarning("fleetix-placement.resume-lost", {
        claimId: claim.id,
        host: claim.host,
      });
      return Option.none();
    }
    const state = yield* Effect.acquireRelease(
      startManagedClaim(claim, {
        initialRunning: true,
        initialRunningConfirmed: initial === "ok",
        initialPersisted: true,
      }),
      (state) => finalizeManagedClaim(state),
    );
    return Option.some(state.handle);
  });

  const releasePersistedClaim = Effect.fn("FleetixPlacement.releasePersistedClaim")(function* <
    E = never,
  >(claim: FleetixActiveClaim, options: PersistedClaimRelease, clearTask?: Effect.Effect<void, E>) {
    if (!enabled) return false;
    const isCurrent =
      options.generation === undefined
        ? undefined
        : sql`
          SELECT 1 FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${options.generation.taskId}
            AND thread_id = ${options.parentThreadId}
            AND ${readJson(sql, "payload_json", "$.remoteChild.fleetixClaim.id")} = ${claim.id}
            AND coalesce(${readJson(sql, "payload_json", "$.remoteChild.stopCount")}, 0) = ${options.generation.stopCount}
            AND coalesce(${readJson(sql, "payload_json", "$.remoteChild.fleetixClaim.confirmedStopped")}, 0) = ${Number(options.confirmedStopped)}
        `.pipe(
            Effect.map((rows) => rows.length === 1),
            Effect.catch((cause) =>
              Effect.logWarning("fleetix-placement.release-generation-read-failed", cause).pipe(
                Effect.as(false),
              ),
            ),
          );
    return yield* withClaimRelease(
      claim.id,
      releaseJournaledClaim(
        claim,
        options.parentThreadId,
        options.confirmedStopped,
        clearTask,
        isCurrent,
      ),
    );
  });

  return FleetixPlacement.of({
    enabled: Effect.succeed(enabled),
    resolveTargetHost,
    resolveProjectKey,
    rankLinks,
    acquireClaim,
    resumeClaim,
    releasePersistedClaim,
  });
});

export const layer = Layer.effect(FleetixPlacement, make);
