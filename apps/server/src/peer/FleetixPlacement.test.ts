import * as HostProcess from "@t3tools/shared/HostProcess";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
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
import * as ProcessRunner from "../processRunner.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import {
  FleetixPlacement,
  layer,
  rankLinkedEnvironments,
  resolveFleetixHostForPeer,
  type FleetixComputeHost,
} from "./FleetixPlacement.ts";

const status = (
  host: string,
  extra?: {
    state?: string;
    stale?: boolean;
    remainingHeadroomBytes?: number | null;
    usableBudgetBytes?: number | null;
  },
) => ({
  host,
  state: "ready",
  stale: false,
  remainingHeadroomBytes: 10,
  usableBudgetBytes: 100,
  localSlots: null,
  occupiedSlots: 0,
  ...extra,
});
const snapshot = {
  epoch: "e",
  revision: 1,
  recommendedHost: "nomad",
  hosts: {
    atlas: status("atlas"),
    nomad: status("nomad"),
    offline: status("offline", {
      state: "unknown",
      stale: true,
      remainingHeadroomBytes: null,
      usableBudgetBytes: null,
    }),
  },
};
const nomadPeer = {
  environmentId: "env-nomad",
  label: "Atlas (misleading display label)",
  urls: ["https://c2-nomad-can.vpn.example.test"],
};

it("binds peers by explicit environment ID or verified endpoint URLs, never display labels", () => {
  expect(
    resolveFleetixHostForPeer(nomadPeer, new Map<string, FleetixComputeHost>([["env-nomad", "atlas"]])),
  ).toEqual({ kind: "matched", host: "atlas" });
  // Display label "nomad" must not override an Atlas URL or bind a URL-less peer.
  expect(
    resolveFleetixHostForPeer(
      { environmentId: "env-atlas", label: "nomad", urls: ["https://c2-atlas-can.lan.example.test"] },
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
    // Unrelated domains whose first DNS label happens to be atlas/nomad must NOT be claimed.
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

it("ranks eligible links and handles nullable headroom on offline hosts without invalidating healthy peers", () => {
  const partialSnapshot = {
    epoch: "e2",
    revision: 2,
    recommendedHost: "atlas",
    hosts: {
      atlas: status("atlas", { remainingHeadroomBytes: 16_000 }),
      nomad: status("nomad", {
        state: "unknown",
        stale: true,
        remainingHeadroomBytes: null,
        usableBudgetBytes: null,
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
      state: "ready",
      remainingHeadroomBytes: 16_000,
      recommended: true,
    },
  ]);
  expect(rankLinkedEnvironments(links, snapshot, new Map()).map((entry) => entry.host)).toEqual([
    "nomad",
    "atlas",
  ]);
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
  holder: claim.holder,
  idempotencyKey: "request",
  project: "example",
};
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
    readonly grant?: ProcessRunner.ProcessRunOutput;
    readonly statusData?: unknown;
    readonly heartbeatResult?: ProcessRunner.ProcessRunOutput;
  },
) =>
  Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const pulsed = yield* Deferred.make<void>();
    const placement = yield* FleetixPlacement.pipe(
      Effect.provide(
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
                        return options?.grant ?? output(claim);
                      case "heartbeat":
                        yield* Deferred.succeed(pulsed, undefined);
                        return options?.heartbeatResult ?? output(claim);
                      case "release":
                        return output({ outcome: "released" });
                      default:
                        return yield* Effect.die(new Error("Unexpected command"));
                    }
                  }),
              }),
            ),
          ),
        ),
      ),
    );
    return { placement, calls, pulsed };
  });

it.effect("disabled placement never invokes canix", () =>
  Effect.gen(function* () {
    const { placement, calls } = yield* fixture({});
    expect(yield* placement.enabled).toBe(false);
    expect(yield* placement.status).toEqual(Option.none());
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
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handleOption = yield* placement.acquireClaim(input);
        expect(Option.isSome(handleOption)).toBe(true);
        const handle = Option.getOrThrow(handleOption);
        expect(handle.claim).toEqual(claim);
        expect(calls[0]).toMatchObject({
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
            "example",
            "--memory",
            "4GiB",
            "--nomad-only",
          ],
        });
        yield* handle.markRunning();
        expect(calls[1]?.args).toEqual([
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
        expect(calls[2]?.args).toEqual(calls[1]?.args);
        handle.confirmStopped();
      }),
    );
    expect(calls[3]).toMatchObject({ args: releaseConfirmed, timeout: "10 seconds" });
    yield* TestClock.adjust("10 seconds");
    expect(calls).toHaveLength(4);
  }),
);

it.effect("decodes nullable headroom in status snapshots and fails closed on conflicting URLs", () =>
  Effect.gen(function* () {
    const { placement } = yield* fixture(
      { CANICODE_FLEETIX_PLACEMENT: "1" },
      {
        statusData: {
          epoch: "e",
          revision: 3,
          recommendedHost: "atlas",
          hosts: {
            atlas: status("atlas", { remainingHeadroomBytes: 16_000 }),
            nomad: status("nomad", {
              state: "unknown",
              stale: true,
              remainingHeadroomBytes: null,
              usableBudgetBytes: null,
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

it.effect("releases without confirmed-stopped on interruption and resumes renewal after restart", () =>
  Effect.gen(function* () {
    const { placement, calls, pulsed } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" });
    const acquired = yield* Deferred.make<void>();
    const fiber = yield* Effect.scoped(
      placement
        .acquireClaim(input)
        .pipe(Effect.andThen(Deferred.succeed(acquired, undefined)), Effect.andThen(Effect.never)),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(acquired);
    yield* Fiber.interrupt(fiber);
    expect(calls.map(({ args }) => args[4])).toEqual(["claim", "release"]);
    expect(calls[1]?.args).toEqual(releaseUnconfirmed);

    yield* Effect.scoped(
      Effect.gen(function* () {
        const resumed = Option.getOrThrow(yield* placement.resumeClaim(claim));
        yield* Deferred.await(pulsed);
        resumed.confirmStopped();
      }),
    );
    expect(calls.map(({ args }) => args[4])).toEqual(["claim", "release", "heartbeat", "release"]);
    expect(calls[3]?.args).toEqual(releaseConfirmed);

    // If the resumed running heartbeat fails, release must NOT claim --unit-confirmed-stopped.
    const failedResume = yield* fixture(
      { CANICODE_FLEETIX_PLACEMENT: "1" },
      { heartbeatResult: output(null, 1) },
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const resumed = Option.getOrThrow(yield* failedResume.placement.resumeClaim(claim));
        yield* Deferred.await(failedResume.pulsed);
        resumed.confirmStopped();
      }),
    );
    expect(failedResume.calls.map(({ args }) => args[4])).toEqual(["heartbeat", "release"]);
    expect(failedResume.calls[1]?.args).toEqual(releaseUnconfirmed);
  }),
);

it.effect("PeerForwarding.links attaches advisory Fleetix placement and skips read-only links for recommendation", () =>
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
    // Nomad is read-only, so recommendation must fall back to launch-capable Atlas.
    expect(result.recommendedEnvironmentId).toBe(envAtlas);
    expect(result.links.find((l) => l.environmentId === envNomad)?.placement).toEqual({
      host: "nomad",
      state: "ready",
      remainingHeadroomBytes: 10,
      recommended: false,
    });
    expect(result.links.find((l) => l.environmentId === envAtlas)?.placement).toEqual({
      host: "atlas",
      state: "ready",
      remainingHeadroomBytes: 10,
      recommended: false,
    });
    expect(result.links.find((l) => l.environmentId === envExt)?.placement).toBeUndefined();
  }),
);
