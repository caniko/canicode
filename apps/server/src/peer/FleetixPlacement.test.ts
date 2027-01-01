import * as HostProcess from "@t3tools/shared/HostProcess";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as Digest from "effect/crypto/Digest";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProcessRunner from "../processRunner.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import {
  FleetixPlacement,
  layer,
  rankLinkedEnvironments,
  resolveFleetixHostForPeer,
  resolveFleetixProjectKey,
  type FleetixComputeHost,
} from "./FleetixPlacement.ts";

const status = (
  host: string,
  extra?: {
    state?: string;
    stale?: boolean;
    remainingHeadroomBytes?: number | null;
    projects?: Record<string, unknown>;
  },
) => ({
  host,
  state: "free",
  stale: false,
  remainingHeadroomBytes: 10,
  ...extra,
});
const snapshot = {
  recommendedHost: "nomad",
  hosts: {
    atlas: status("atlas"),
    nomad: status("nomad", { projects: { phemus: { memoryMaxBytes: 25_000_000_000 } } }),
    offline: status("offline", {
      state: "unknown",
      stale: true,
      remainingHeadroomBytes: null,
    }),
  },
};
const nomadPeer = {
  environmentId: "env-nomad",
  label: "Atlas (misleading display label)",
  urls: ["https://c2-nomad-can.vpn.example.test"],
};

it("binds peers by explicit environment ID or Canix endpoint URLs, never display labels or bare hostnames", () => {
  expect(
    resolveFleetixHostForPeer(
      nomadPeer,
      new Map<string, FleetixComputeHost>([["env-nomad", "atlas"]]),
    ),
  ).toEqual({ kind: "matched", host: "atlas" });
  expect(
    resolveFleetixHostForPeer(
      {
        environmentId: "env-atlas",
        label: "nomad",
        urls: ["https://c2-atlas-can.lan.example.test"],
      },
      new Map(),
    ),
  ).toEqual({ kind: "matched", host: "atlas" });
  expect(
    resolveFleetixHostForPeer({ environmentId: "env-atlas", label: "nomad", urls: [] }, new Map()),
  ).toEqual({ kind: "unmanaged" });
  for (const [url, expected] of [
    ["https://c2-nomad-can.vpn.example.test", { kind: "matched", host: "nomad" }],
    ["https://m3-atlas-can.lan.example.test", { kind: "matched", host: "atlas" }],
    ["https://canicode-nomad-can.tailnet.test", { kind: "matched", host: "nomad" }],
    ["https://atlas.example.org", { kind: "unmanaged" }],
    ["https://nomad", { kind: "unmanaged" }],
    ["https://m3-atlasx-can.test", { kind: "unmanaged" }],
    ["https://vps.example.test", { kind: "unmanaged" }],
    ["not a URL", { kind: "unmanaged" }],
  ] as const) {
    expect(
      resolveFleetixHostForPeer({ environmentId: "env-x", label: "other", urls: [url] }, new Map()),
    ).toEqual(expected);
  }
  expect(
    resolveFleetixHostForPeer(
      {
        environmentId: "env-conflict",
        label: "both",
        urls: ["https://c2-atlas-can.lan.test", "https://c2-nomad-can.vpn.test"],
      },
      new Map(),
    ),
  ).toEqual({ kind: "ambiguous", hosts: ["atlas", "nomad"] });
});

it("resolves Fleetix project keys for nomad against configured slices and never passes raw UUIDs", () => {
  const nomadProjects = { phemus: { memoryMaxBytes: 1 } };
  expect(
    resolveFleetixProjectKey(
      "nomad",
      {
        id: "550e8400-e29b-41d4-a716-446655440000",
        title: "Phemus",
        workspaceRoot: "/data/nvme0/can/projects/owned/phemus",
      },
      nomadProjects,
      new Map(),
    ),
  ).toEqual({ ok: true, project: "phemus" });
  expect(
    resolveFleetixProjectKey(
      "nomad",
      { id: "proj-uuid-1", title: "Custom", workspaceRoot: "/tmp/other" },
      nomadProjects,
      new Map([["proj-uuid-1", "phemus"]]),
    ),
  ).toEqual({ ok: true, project: "phemus" });
  expect(
    resolveFleetixProjectKey(
      "nomad",
      { id: "proj-uuid-unmapped", title: "Unmapped", workspaceRoot: "/tmp/unmapped" },
      nomadProjects,
      new Map(),
    ),
  ).toMatchObject({ ok: false });
  // Atlas omits --project if no slug matches rather than forwarding a Canicode UUID.
  expect(
    resolveFleetixProjectKey("atlas", { id: "project:UUID-123" }, undefined, new Map()),
  ).toEqual({ ok: true, project: undefined });
});

it("ranks only fresh free hosts (never busy, saturated, detached, or unknown) and tolerates null headroom", () => {
  const partialSnapshot = {
    recommendedHost: "atlas",
    hosts: {
      atlas: status("atlas", { state: "free", remainingHeadroomBytes: 16_000 }),
      nomad: status("nomad", {
        state: "unknown",
        stale: true,
        remainingHeadroomBytes: null,
      }),
    },
  };
  const links = [
    { environmentId: "env-atlas", label: "Atlas", urls: ["https://c2-atlas-can.lan.test"] },
    { environmentId: "env-nomad", label: "Nomad", urls: ["https://c2-nomad-can.vpn.test"] },
    { environmentId: "env-ext", label: "External", urls: ["https://vps.example.test"] },
  ];
  expect(rankLinkedEnvironments(links, partialSnapshot, new Map())).toEqual([
    {
      link: links[0],
      host: "atlas",
      state: "free",
      remainingHeadroomBytes: 16_000,
      recommended: true,
    },
  ]);
  for (const nonFree of ["busy", "saturated", "detached", "unknown"]) {
    expect(
      rankLinkedEnvironments(
        links,
        {
          recommendedHost: null,
          hosts: {
            atlas: status("atlas", { state: nonFree }),
            nomad: status("nomad", { state: nonFree }),
          },
        },
        new Map(),
      ),
    ).toEqual([]);
  }
});

const output = (data: unknown, code = 0): ProcessRunner.ProcessRunOutput => ({
  code: ExitCode(code),
  stdout: JSON.stringify({ schemaVersion: 1, ok: true, data }),
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const claim = {
  id: "claim-1",
  host: "nomad" as const,
  holder: "remote-holder",
  stage: "pending",
};
const input = {
  targetHost: "nomad" as const,
  parentThreadId: "parent",
  holder: claim.holder,
  idempotencyKey: "request",
  project: "phemus",
};
const confirmedProof = { parentThreadId: input.parentThreadId, confirmedStopped: true };
const releaseConfirmed = [
  "--output",
  "json",
  "host",
  "compute",
  "release",
  claim.id,
  "--holder",
  claim.holder,
  "--unit-confirmed-stopped",
];
const releaseUnconfirmed = [
  "--output",
  "json",
  "host",
  "compute",
  "release",
  claim.id,
  "--holder",
  claim.holder,
];

const fixture = (
  env: NodeJS.ProcessEnv,
  options?: {
    readonly database?: Context.Context<SqlClient.SqlClient>;
    readonly grant?: ProcessRunner.ProcessRunOutput;
    readonly statusData?: unknown;
    readonly firstReleaseResult?: ProcessRunner.ProcessRunOutput;
    readonly beforeClaimReply?: Effect.Effect<void>;
    readonly beforeReleaseReply?: Effect.Effect<void>;
    readonly heartbeatResult?:
      | ProcessRunner.ProcessRunOutput
      | ((attempt: number) => ProcessRunner.ProcessRunOutput);
  },
) =>
  Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    let heartbeats = 0;
    let releases = 0;
    const pulsed = yield* Deferred.make<void>();
    const database = options?.database ?? (yield* Layer.build(Sqlite.layerMemory));
    const services = yield* Layer.build(
      layer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(HostProcess.Environment, env),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (call) =>
                Effect.gen(function* () {
                  calls.push(call);
                  switch (call.args[4]) {
                    case "status":
                      return output(options?.statusData ?? snapshot);
                    case "claim":
                      yield* options?.beforeClaimReply ?? Effect.void;
                      return options?.grant ?? output(claim);
                    case "heartbeat": {
                      heartbeats += 1;
                      if (heartbeats >= 2) yield* Deferred.succeed(pulsed, undefined);
                      const reply =
                        typeof options?.heartbeatResult === "function"
                          ? options.heartbeatResult(heartbeats)
                          : options?.heartbeatResult;
                      return reply ?? output(claim);
                    }
                    case "release":
                      yield* options?.beforeReleaseReply ?? Effect.void;
                      return (
                        (++releases === 1 ? options?.firstReleaseResult : undefined) ??
                        output({ outcome: "released" })
                      );
                    default:
                      return yield* Effect.die(new Error("Unexpected command"));
                  }
                }),
            }),
          ),
        ),
        Layer.provide(Layer.succeedContext(database)),
      ),
    );
    const placement = Context.get(services, FleetixPlacement);
    return { placement, calls, pulsed };
  });

it.effect("disabled placement never invokes canix", () =>
  Effect.gen(function* () {
    const { placement, calls } = yield* fixture({});
    expect(yield* placement.enabled).toBe(false);
    expect(yield* placement.resolveTargetHost(nomadPeer)).toEqual(Option.none());
    expect(yield* placement.rankLinks([nomadPeer])).toEqual([]);
    expect(yield* Effect.scoped(placement.acquireClaim(input))).toEqual(Option.none());
    expect(calls).toEqual([]);
  }),
);

it.effect("admits a host, marks running immediately, renews, and releases confirmed stop", () =>
  Effect.gen(function* () {
    const { placement, calls, pulsed } = yield* fixture({
      CANICODE_FLEETIX_PLACEMENT: "true",
      CANICODE_FLEETIX_CANIX_BIN: "/bin/canix-fixture",
      CANICODE_FLEETIX_CLAIM_TTL_SECS: "25",
      CANICODE_FLEETIX_CLAIM_MEMORY: "4GiB",
    });
    expect(yield* placement.resolveTargetHost(nomadPeer)).toEqual(Option.some("nomad"));
    expect(
      yield* placement.resolveProjectKey("nomad", {
        id: "uuid-1",
        workspaceRoot: "/data/owned/phemus",
      }),
    ).toBe("phemus");
    expect(
      yield* Effect.flip(
        placement.resolveProjectKey("nomad", {
          id: "uuid-2",
          title: "Missing",
          workspaceRoot: "/data/owned/missing",
        }),
      ),
    ).toMatchObject({ _tag: "FleetixUnmappedProjectError", targetHost: "nomad" });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handleOption = yield* placement.acquireClaim(input);
        expect(Option.isSome(handleOption)).toBe(true);
        const handle = Option.getOrThrow(handleOption);
        expect(handle.claim).toEqual(claim);
        expect(calls[2]).toMatchObject({
          command: "/bin/canix-fixture",
          args: [
            "--output",
            "json",
            "host",
            "compute",
            "claim",
            "--ttl-secs",
            "30",
            "--holder",
            claim.holder,
            "--idempotency-key",
            "request",
            "--project",
            "phemus",
            "--memory",
            "4GiB",
            "--nomad-only",
          ],
        });
        yield* handle.markRunning();
        expect(calls[3]?.args).toEqual([
          "--output",
          "json",
          "host",
          "compute",
          "heartbeat",
          claim.id,
          "--holder",
          claim.holder,
          "--ttl-secs",
          "30",
          "--running",
        ]);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pulsed);
        expect(calls[4]?.args).toEqual(calls[3]?.args);
        handle.confirmStopped();
      }),
    );
    expect(calls[5]).toMatchObject({ args: releaseConfirmed, timeout: "10 seconds" });
    yield* TestClock.adjust("10 seconds");
    expect(calls).toHaveLength(6);
  }),
);

it.effect(
  "decodes nullable headroom in status snapshots and fails closed on conflicting URLs",
  () =>
    Effect.gen(function* () {
      const { placement } = yield* fixture(
        { CANICODE_FLEETIX_PLACEMENT: "1" },
        {
          statusData: {
            recommendedHost: "atlas",
            hosts: {
              atlas: status("atlas", { state: "free", remainingHeadroomBytes: 16_000 }),
              nomad: status("nomad", {
                state: "unknown",
                stale: true,
                remainingHeadroomBytes: null,
              }),
            },
          },
        },
      );
      const ranked = yield* placement.rankLinks([
        { environmentId: "env-atlas", label: "Atlas", urls: ["https://c2-atlas-can.lan.test"] },
        nomadPeer,
      ]);
      expect(ranked.map((entry) => entry.host)).toEqual(["atlas"]);
      expect(
        yield* Effect.flip(
          placement.resolveTargetHost({
            environmentId: "env-ambiguous",
            label: "Both",
            urls: ["https://c2-atlas-can.lan.test", "https://c2-nomad-can.vpn.test"],
          }),
        ),
      ).toMatchObject({ _tag: "FleetixPlacementBusyError", reason: "ambiguous_host" });
    }),
);

it.effect("refuses busy and malformed claims without starting a heartbeat", () =>
  Effect.gen(function* () {
    for (const grant of [output(null, 1), { ...output(null), stdout: "invalid JSON" }]) {
      const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" }, { grant });
      expect(yield* Effect.flip(Effect.scoped(placement.acquireClaim(input)))).toMatchObject({
        _tag: "FleetixPlacementBusyError",
        targetHost: "nomad",
      });
      expect(calls.map(({ args }) => args[4])).toEqual(["claim"]);
    }
  }),
);

it.effect("releases a mismatched grant unconfirmed before failing admission", () =>
  Effect.gen(function* () {
    const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" });
    yield* Effect.scoped(
      Effect.gen(function* () {
        expect(
          yield* Effect.flip(placement.acquireClaim({ ...input, targetHost: "atlas" })),
        ).toMatchObject({
          _tag: "FleetixPlacementBusyError",
          targetHost: "atlas",
          reason: "Hub granted nomad instead.",
        });
        expect(calls[0]?.args.slice(-1)).toEqual(["--local-only"]);
        expect(calls[1]?.args).toEqual(releaseUnconfirmed);
      }),
    );
    expect(calls).toHaveLength(2);
  }),
);

it.effect.each([
  { outcome: "released", accepted: true },
  { outcome: "reconciling", accepted: true },
  { outcome: "already_released", accepted: false },
  { outcome: "error", accepted: false },
  { outcome: "future_outcome", accepted: false },
  { outcome: " RELEASED ", accepted: false },
])("only accepts documented Hub release outcomes: $outcome", ({ outcome, accepted }) =>
  Effect.gen(function* () {
    const { placement } = yield* fixture(
      { CANICODE_FLEETIX_PLACEMENT: "1" },
      { firstReleaseResult: output({ outcome }) },
    );
    expect(yield* placement.releasePersistedClaim(claim, confirmedProof)).toBe(accepted);
  }),
);

it.effect("retains a failed finalizer release across restart until the Hub acknowledges it", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(Sqlite.layerMemory);
    const sql = Context.get(database, SqlClient.SqlClient);
    const saved = sql`SELECT confirmed_stopped FROM fleetix_claim_journal`;
    const env = { CANICODE_FLEETIX_PLACEMENT: "1" };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { placement, calls } = yield* fixture(env, {
          database,
          firstReleaseResult: output({ outcome: "error" }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = Option.getOrThrow(yield* placement.acquireClaim(input));
            yield* handle.markRunning();
            handle.confirmStopped();
          }),
        );
        expect(calls.at(-1)?.args).toEqual(releaseConfirmed);
        expect(yield* saved).toEqual([{ confirmed_stopped: 1 }]);
      }),
    );

    const recovered = yield* fixture(env, { database, firstReleaseResult: output(null, 1) });
    yield* TestClock.adjust("0 seconds");
    expect(recovered.calls.map(({ args }) => args)).toEqual([releaseConfirmed]);
    expect(yield* saved).toEqual([{ confirmed_stopped: 1 }]);
    yield* TestClock.adjust("5 seconds");
    expect(recovered.calls.map(({ args }) => args)).toEqual([releaseConfirmed, releaseConfirmed]);
    expect(yield* saved).toEqual([]);
  }),
);

it.effect("retries a failed orphan release and reopens admission without a restart", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(Sqlite.layerMemory);
    const sql = Context.get(database, SqlClient.SqlClient);
    const saved = sql`SELECT claim_id FROM fleetix_claim_journal`;
    const { placement, calls } = yield* fixture(
      { CANICODE_FLEETIX_PLACEMENT: "1" },
      { database, firstReleaseResult: output(null, 1) },
    );
    yield* Effect.scoped(placement.acquireClaim(input));
    expect(yield* saved).toEqual([{ claim_id: claim.id }]);
    expect(yield* Effect.scoped(placement.acquireClaim(input)).pipe(Effect.flip)).toMatchObject({
      _tag: "FleetixPlacementBusyError",
    });

    yield* TestClock.adjust("5 seconds");
    expect(yield* saved).toEqual([]);
    expect(calls.filter(({ args }) => args[4] === "release").map(({ args }) => args)).toEqual([
      releaseUnconfirmed,
      releaseUnconfirmed,
    ]);

    yield* Effect.scoped(
      placement
        .acquireClaim(input)
        .pipe(Effect.tap((handle) => Effect.sync(() => Option.getOrThrow(handle).detach()))),
    );
  }),
);

it.effect.each(["release pending", "grant reply delayed"] as const)(
  "rejects a same-key retry racing an orphan finalizer: %s",
  (ordering) =>
    Effect.gen(function* () {
      const acquired = yield* Deferred.make<void>();
      const closeOrphan = yield* Deferred.make<void>();
      const releasing = yield* Deferred.make<void>();
      const finishRelease = yield* Deferred.make<void>();
      const retryGrant = yield* Deferred.make<void>();
      const finishGrant = yield* Deferred.make<void>();
      let grants = 0;
      const { placement, calls } = yield* fixture(
        { CANICODE_FLEETIX_PLACEMENT: "1" },
        {
          beforeClaimReply: Effect.suspend(() =>
            ++grants === 2
              ? Deferred.succeed(retryGrant, undefined).pipe(
                  Effect.andThen(Deferred.await(finishGrant)),
                )
              : Effect.void,
          ),
          beforeReleaseReply: Deferred.succeed(releasing, undefined).pipe(
            Effect.andThen(Deferred.await(finishRelease)),
          ),
        },
      );
      const orphan = yield* Effect.scoped(
        placement
          .acquireClaim(input)
          .pipe(
            Effect.andThen(Deferred.succeed(acquired, undefined)),
            Effect.andThen(Deferred.await(closeOrphan)),
          ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(acquired);
      if (ordering === "release pending") {
        yield* Deferred.succeed(closeOrphan, undefined);
        yield* Deferred.await(releasing);
      }

      const retry = yield* Effect.scoped(
        placement
          .acquireClaim(input)
          .pipe(Effect.tap((handle) => Effect.sync(() => Option.getOrUndefined(handle)?.detach()))),
      ).pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(retryGrant);
      if (ordering === "grant reply delayed") {
        yield* Deferred.succeed(closeOrphan, undefined);
        yield* Deferred.await(releasing);
        yield* Deferred.succeed(finishRelease, undefined);
        yield* Fiber.join(orphan);
      }
      yield* Deferred.succeed(finishGrant, undefined);
      const result = yield* Fiber.await(retry);
      yield* Deferred.succeed(finishRelease, undefined);
      yield* Fiber.join(orphan);
      expect(result).toMatchObject({
        _tag: "Success",
        value: { _tag: "FleetixPlacementBusyError" },
      });
      expect(calls.filter(({ args }) => args[4] === "release").map(({ args }) => args)).toEqual([
        releaseUnconfirmed,
      ]);
    }),
);

it.effect.each(["journal DELETE", "task clearance"] as const)(
  "retains Hub acknowledgement and fences grants across a failed %s",
  (failure) =>
    Effect.gen(function* () {
      const database = yield* Layer.build(Sqlite.layerMemory);
      const sql = Context.get(database, SqlClient.SqlClient);
      const grantPending = yield* Deferred.make<void>();
      const finishGrant = yield* Deferred.make<void>();
      let grants = 0;
      const { placement, calls } = yield* fixture(
        { CANICODE_FLEETIX_PLACEMENT: "1" },
        {
          database,
          beforeClaimReply: Effect.suspend(() =>
            ++grants === 2
              ? Deferred.succeed(grantPending, undefined).pipe(
                  Effect.andThen(Deferred.await(finishGrant)),
                )
              : Effect.void,
          ),
        },
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = Option.getOrThrow(yield* placement.acquireClaim(input));
          handle.markPersisted();
        }),
      );
      if (failure === "journal DELETE") {
        yield* sql`
        CREATE TRIGGER reject_claim_delete BEFORE DELETE ON fleetix_claim_journal
        BEGIN SELECT RAISE(ABORT, 'injected DELETE failure'); END
      `;
      }
      const retry = yield* Effect.scoped(
        placement
          .acquireClaim(input)
          .pipe(Effect.tap((handle) => Effect.sync(() => Option.getOrUndefined(handle)?.detach()))),
      ).pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(grantPending);
      let clearAttempts = 0;
      const clearTask = Effect.suspend(() =>
        ++clearAttempts === 1 && failure === "task clearance"
          ? Effect.fail("task write failed")
          : Effect.void,
      );
      const release = placement.releasePersistedClaim(claim, confirmedProof, clearTask);
      const saved = sql`SELECT claim_id FROM fleetix_claim_journal`;
      if (failure === "journal DELETE") expect(yield* release).toBe(true);
      else expect(yield* Effect.flip(release)).toBe("task write failed");
      expect(calls.at(-1)?.args).toEqual(releaseConfirmed);
      expect(yield* saved).toEqual([{ claim_id: claim.id }]);
      yield* Deferred.succeed(finishGrant, undefined);
      expect(yield* Fiber.join(retry)).toMatchObject({ _tag: "FleetixPlacementBusyError" });
      if (failure === "journal DELETE") {
        yield* sql`DROP TRIGGER reject_claim_delete`;
        yield* TestClock.adjust("5 seconds");
      } else {
        expect(yield* release).toBe(true);
      }
      expect(calls.filter(({ args }) => args[4] === "release").map(({ args }) => args)).toEqual([
        releaseConfirmed,
      ]);
      expect(yield* saved).toEqual([]);
      expect(clearAttempts).toBe(failure === "task clearance" ? 2 : 1);
    }),
);

it.effect.each(["task clearance", "Hub acknowledgement write"] as const)(
  "restores the release fence after a failed %s and restart",
  (failure) =>
    Effect.gen(function* () {
      const database = yield* Layer.build(Sqlite.layerMemory);
      const sql = Context.get(database, SqlClient.SqlClient);
      const env = { CANICODE_FLEETIX_PLACEMENT: "1" };
      const task = sql`SELECT json_extract(payload_json, '$.remoteChild.fleetixClaim.id') AS claim
      FROM orchestration_v2_projection_subagents WHERE subagent_id = 'remote-task'`;
      const journal = sql`SELECT hub_acknowledged, release_attempted FROM fleetix_claim_journal`;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { placement, calls } = yield* fixture(env, { database });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = Option.getOrThrow(yield* placement.acquireClaim(input));
              yield* sql`
              INSERT INTO orchestration_v2_projection_subagents
                (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
              VALUES ('remote-task', ${input.parentThreadId}, 'parent-node', 'remote', 'app_owned',
                'completed', '2026-01-01', ${JSON.stringify({ remoteChild: { fleetixClaim: claim } })})
            `;
              handle.markPersisted();
            }),
          );
          if (failure === "task clearance") {
            expect(
              yield* placement
                .releasePersistedClaim(claim, confirmedProof, Effect.fail("task write failed"))
                .pipe(Effect.flip),
            ).toBe("task write failed");
          } else {
            yield* sql`
            CREATE TRIGGER reject_hub_ack BEFORE UPDATE OF hub_acknowledged ON fleetix_claim_journal
            BEGIN SELECT RAISE(ABORT, 'injected ack write failure'); END
          `;
            expect(yield* placement.releasePersistedClaim(claim, confirmedProof)).toBe(false);
          }
          expect(calls.filter(({ args }) => args[4] === "release").map(({ args }) => args)).toEqual(
            [releaseConfirmed],
          );
          expect(yield* task).toEqual([{ claim: claim.id }]);
          expect(yield* journal).toEqual([
            { hub_acknowledged: Number(failure === "task clearance"), release_attempted: 1 },
          ]);
        }),
      );

      if (failure === "Hub acknowledgement write") yield* sql`DROP TRIGGER reject_hub_ack`;
      const { placement, calls } = yield* fixture(env, { database });
      expect(yield* Effect.scoped(placement.acquireClaim(input)).pipe(Effect.flip)).toMatchObject({
        reason: "Hub is still reconciling this claim.",
      });
      expect(yield* task).toEqual([{ claim: claim.id }]);
      expect(yield* journal).toEqual([
        { hub_acknowledged: Number(failure === "task clearance"), release_attempted: 1 },
      ]);
      expect(calls.filter(({ args }) => args[4] === "release")).toEqual([]);
      const clearTask = sql`
      UPDATE orchestration_v2_projection_subagents
      SET payload_json = json_remove(payload_json, '$.remoteChild.fleetixClaim')
      WHERE subagent_id = 'remote-task'
    `.pipe(Effect.asVoid);
      expect(
        yield* placement.releasePersistedClaim(
          claim,
          { ...confirmedProof, confirmedStopped: false },
          clearTask,
        ),
      ).toBe(true);
      expect(yield* task).toEqual([{ claim: null }]);
      expect(yield* journal).toEqual([]);
      yield* Effect.scoped(
        placement
          .acquireClaim(input)
          .pipe(Effect.tap((handle) => Effect.sync(() => Option.getOrThrow(handle).detach()))),
      );
      expect(calls.filter(({ args }) => args[4] === "release").map(({ args }) => args)).toEqual(
        failure === "Hub acknowledgement write" ? [releaseUnconfirmed] : [],
      );
    }),
);

it.effect("fences an already-upgraded task-only claim until its follower clears it", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(Sqlite.layerMemory);
    const sql = Context.get(database, SqlClient.SqlClient);
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES ('remote-task', ${input.parentThreadId}, 'node', 'remote', 'app_owned',
        'completed', '2026-01-01', ${JSON.stringify({ remoteChild: { fleetixClaim: claim } })})
    `;
    const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" }, { database });
    expect(yield* Effect.scoped(placement.acquireClaim(input)).pipe(Effect.flip)).toMatchObject({
      reason: "Hub is still reconciling this claim.",
    });
    expect(
      yield* placement.releasePersistedClaim(
        claim,
        confirmedProof,
        sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'remote-task'`.pipe(
          Effect.asVoid,
        ),
      ),
    ).toBe(true);
    expect(calls.filter(({ args }) => args[4] === "release")).toEqual([]);
    yield* Effect.scoped(
      placement
        .acquireClaim(input)
        .pipe(Effect.tap((handle) => Effect.sync(() => Option.getOrThrow(handle).detach()))),
    );
  }),
);

it.effect("a paused release cannot send confirmed proof from a superseded Stop", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(Sqlite.layerMemory);
    const sql = Context.get(database, SqlClient.SqlClient);
    const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" }, { database });
    const taskId = "remote-task";
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES (${taskId}, ${input.parentThreadId}, 'node', 'remote', 'app_owned', 'interrupted',
        '2026-01-01', ${JSON.stringify({
          remoteChild: {
            stopCount: 1,
            stoppedThere: true,
            fleetixClaim: { ...claim, confirmedStopped: true },
          },
        })})
    `;
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const release = (stopCount: number, confirmedStopped: boolean) =>
      placement.releasePersistedClaim(claim, {
        ...confirmedProof,
        confirmedStopped,
        generation: { taskId, stopCount },
      });
    const stale = yield* Deferred.succeed(paused, undefined).pipe(
      Effect.andThen(Deferred.await(resume)),
      Effect.andThen(release(1, true)),
      Effect.forkScoped,
    );
    yield* Deferred.await(paused);
    yield* sql`
      UPDATE orchestration_v2_projection_subagents
      SET payload_json = ${JSON.stringify({
        remoteChild: {
          stopCount: 2,
          stopUnavailable: true,
          fleetixClaim: { ...claim, confirmedStopped: false },
        },
      })}
      WHERE subagent_id = ${taskId}
    `;
    yield* Deferred.succeed(resume, undefined);
    expect(yield* Fiber.join(stale)).toBe(false);
    expect(yield* release(2, false)).toBe(true);
    expect(calls.filter(({ args }) => args[4] === "release").map(({ args }) => args)).toEqual([
      releaseUnconfirmed,
    ]);
  }),
);

it.effect.each(["owner lookup after failed INSERT", "proof UPDATE"] as const)(
  "fences an orphan and retries a failed %s before releasing",
  (failure) =>
    Effect.gen(function* () {
      const database = yield* Layer.build(Sqlite.layerMemory);
      const sql = Context.get(database, SqlClient.SqlClient);
      const { placement, calls } = yield* fixture(
        { CANICODE_FLEETIX_PLACEMENT: "1" },
        { database },
      );
      if (failure === "owner lookup after failed INSERT") {
        yield* sql`
          CREATE TRIGGER reject_claim_insert BEFORE INSERT ON fleetix_claim_journal
          BEGIN SELECT RAISE(ABORT, 'injected INSERT failure'); END
        `;
        yield* sql`ALTER TABLE orchestration_v2_projection_subagents RENAME TO tasks_unavailable`;
        expect(yield* Effect.scoped(placement.acquireClaim(input)).pipe(Effect.flip)).toMatchObject(
          {
            reason: "Unable to record the granted Fleetix claim.",
          },
        );
        expect(yield* sql`SELECT claim_id FROM fleetix_claim_journal`).toEqual([]);
      } else {
        yield* sql`
          CREATE TRIGGER reject_claim_proof BEFORE UPDATE ON fleetix_claim_journal
          BEGIN SELECT RAISE(ABORT, 'injected UPDATE failure'); END
        `;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = Option.getOrThrow(yield* placement.acquireClaim(input));
            yield* handle.markRunning();
            handle.confirmStopped();
          }),
        );
      }

      expect(yield* Effect.scoped(placement.acquireClaim(input)).pipe(Effect.flip)).toMatchObject({
        reason: "Hub is still reconciling this claim.",
      });
      expect(calls.filter(({ args }) => args[4] === "release")).toEqual([]);
      if (failure === "owner lookup after failed INSERT") {
        yield* sql`ALTER TABLE tasks_unavailable RENAME TO orchestration_v2_projection_subagents`;
        yield* sql`DROP TRIGGER reject_claim_insert`;
      } else {
        yield* sql`DROP TRIGGER reject_claim_proof`;
      }
      yield* TestClock.adjust("5 seconds");
      expect(calls.filter(({ args }) => args[4] === "release").map(({ args }) => args)).toEqual([
        failure === "proof UPDATE" ? releaseConfirmed : releaseUnconfirmed,
      ]);
      expect(yield* sql`SELECT claim_id FROM fleetix_claim_journal`).toEqual([]);
    }),
);

it.effect("does not release an unowned Hub grant until its release intent can be journaled", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(Sqlite.layerMemory);
    const sql = Context.get(database, SqlClient.SqlClient);
    const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" }, { database });
    yield* sql`
      CREATE TRIGGER reject_claim_insert BEFORE INSERT ON fleetix_claim_journal
      BEGIN SELECT RAISE(ABORT, 'injected INSERT failure'); END
    `;
    const error = yield* Effect.scoped(placement.acquireClaim(input)).pipe(Effect.flip);
    expect(error.reason).toBe("Unable to record the granted Fleetix claim.");
    expect(calls.filter(({ args }) => args[4] === "release")).toEqual([]);
    yield* sql`DROP TRIGGER reject_claim_insert`;
    yield* TestClock.adjust("5 seconds");
    expect(calls.slice(1).map(({ args }) => args)).toEqual([releaseUnconfirmed]);
    expect(yield* sql`SELECT claim_id FROM fleetix_claim_journal`).toEqual([]);
  }),
);

it.effect(
  "hands off persisted live claims unfenced on shutdown and drops lost leases on resume",
  () =>
    Effect.gen(function* () {
      // Unpersisted claim interrupted before launch: release unconfirmed.
      const unpersisted = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" });
      const acquired1 = yield* Deferred.make<void>();
      const fiber1 = yield* Effect.scoped(
        unpersisted.placement
          .acquireClaim(input)
          .pipe(
            Effect.andThen(Deferred.succeed(acquired1, undefined)),
            Effect.andThen(Effect.never),
          ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(acquired1);
      yield* Fiber.interrupt(fiber1);
      expect(unpersisted.calls.map(({ args }) => args[4])).toEqual(["claim", "release"]);
      expect(unpersisted.calls[1]?.args).toEqual(releaseUnconfirmed);

      // Persisted live claim interrupted on coordinator shutdown: do NOT fence/release it!
      const persisted = yield* fixture(
        { CANICODE_FLEETIX_PLACEMENT: "1" },
        { firstReleaseResult: output(null, 1) },
      );
      const acquired2 = yield* Deferred.make<void>();
      const fiber2 = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = Option.getOrThrow(yield* persisted.placement.acquireClaim(input));
          handle.markPersisted();
          yield* Deferred.succeed(acquired2, undefined);
          return yield* Effect.never;
        }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(acquired2);
      yield* Fiber.interrupt(fiber2);
      expect(persisted.calls.map(({ args }) => args[4])).toEqual(["claim"]);

      // Closing a resumed claim only stops its pulse; the saved task owns release and its retry.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const resumed = Option.getOrThrow(yield* persisted.placement.resumeClaim(claim));
          resumed.confirmStopped();
        }),
      );
      expect(persisted.calls.map(({ args }) => args[4])).toEqual(["claim", "heartbeat"]);
      expect(yield* persisted.placement.releasePersistedClaim(claim, confirmedProof)).toBe(false);
      expect(yield* persisted.placement.releasePersistedClaim(claim, confirmedProof)).toBe(true);
      expect(persisted.calls.slice(2).map(({ args }) => args)).toEqual([
        releaseConfirmed,
        releaseConfirmed,
      ]);

      // Lost/fenced claim on resume returns Option.none() without beating or releasing it.
      const lost = yield* fixture(
        { CANICODE_FLEETIX_PLACEMENT: "1" },
        { heartbeatResult: { ...output(null, 1), stderr: "ClaimFenced: claim was fenced" } },
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          expect(yield* lost.placement.resumeClaim(claim)).toEqual(Option.none());
        }),
      );
      expect(lost.calls.map(({ args }) => args[4])).toEqual(["heartbeat"]);

      // Transient heartbeat errors (timeouts or generic credential/cert "expired" diagnostics)
      // must keep renewing instead of abandoning the lease.
      const transient = yield* fixture(
        { CANICODE_FLEETIX_PLACEMENT: "1", CANICODE_FLEETIX_CLAIM_TTL_SECS: "30" },
        {
          heartbeatResult: (attempt) =>
            attempt === 1
              ? { ...output(null, 1), stderr: "TLS certificate expired; retry later" }
              : output(claim),
        },
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          expect(yield* transient.placement.resumeClaim(claim)).not.toEqual(Option.none());
          yield* TestClock.adjust("10 seconds");
          yield* Deferred.await(transient.pulsed);
        }),
      );
      expect(transient.calls.map(({ args }) => args[4])).toEqual(["heartbeat", "heartbeat"]);

      // detach() stops pulse without releasing the shared claim.
      const detached = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = Option.getOrThrow(yield* detached.placement.acquireClaim(input));
          handle.detach();
        }),
      );
      expect(detached.calls.map(({ args }) => args[4])).toEqual(["claim"]);
    }),
);

it.effect(
  "PeerForwarding.links attaches advisory Fleetix placement and skips read-only links for recommendation",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-12-07T00:00:00.000Z");
      const envNomad = EnvironmentId.make("env-nomad");
      const envAtlas = EnvironmentId.make("env-atlas");
      const envExt = EnvironmentId.make("env-ext");
      const placementLayer = layer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(HostProcess.Environment, { CANICODE_FLEETIX_PLACEMENT: "1" }),
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: () => Effect.succeed(output(snapshot)),
            }),
          ),
        ),
        Layer.provide(Sqlite.layerMemory),
      );
      const forwarding = yield* PeerForwarding.PeerForwarding.pipe(
        Effect.provide(
          PeerForwarding.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                placementLayer,
                Layer.mock(PeerMcpClient.PeerMcpClient)({}),
                Layer.mock(Digest.Digest)({}),
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getThreadShell: () =>
                    Effect.succeed({
                      deletedAt: null,
                      linkOrigin: null,
                      runtimeMode: "full-access",
                    } as never),
                }),
                Layer.mock(PeerLinks.PeerLinks)({
                  enabled: Effect.succeed(true),
                  list: Effect.succeed([
                    {
                      environmentId: envAtlas,
                      label: "Atlas",
                      urls: ["https://c2-atlas-can.lan.test"],
                      status: "reachable",
                      access: "full-access",
                      linkedAt: now,
                      expiresAt: now,
                      lastReachedAt: now,
                      lastError: null,
                    },
                    {
                      environmentId: envNomad,
                      label: "Nomad (read-only)",
                      urls: ["https://c2-nomad-can.vpn.test"],
                      status: "reachable",
                      access: "read-only",
                      linkedAt: now,
                      expiresAt: now,
                      lastReachedAt: now,
                      lastError: null,
                    },
                    {
                      environmentId: envExt,
                      label: "VPS",
                      urls: ["https://vps.example.test"],
                      status: "reachable",
                      access: "full-access",
                      linkedAt: now,
                      expiresAt: now,
                      lastReachedAt: now,
                      lastError: null,
                    },
                  ]),
                }),
              ),
            ),
          ),
        ),
      );
      const result = yield* forwarding.links({
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: "ns",
        thread: {
          threadId: ThreadId.make("thread:1"),
          providerSessionId: "session:1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      expect(result.recommendedEnvironmentId).toBe(envAtlas);
      expect(result.links.find((l) => l.environmentId === envNomad)?.placement).toEqual({
        host: "nomad",
        state: "free",
        remainingHeadroomBytes: 10,
        recommended: false,
      });
      expect(result.links.find((l) => l.environmentId === envAtlas)?.placement).toEqual({
        host: "atlas",
        state: "free",
        remainingHeadroomBytes: 10,
        recommended: false,
      });
      expect(result.links.find((l) => l.environmentId === envExt)?.placement).toBeUndefined();
    }),
);
