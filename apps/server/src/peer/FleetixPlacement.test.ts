import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import {
  FleetixPlacement,
  layer,
  rankLinkedEnvironments,
  resolveFleetixHostForPeer,
} from "./FleetixPlacement.ts";

const status = (host: string, extra?: { state?: string; stale?: boolean }) => ({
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
    spare: status("spare", { state: "saturated" }),
    offline: status("offline", { stale: true }),
  },
};
const peer = {
  environmentId: "env-123",
  label: "  NoMaD ",
  urls: ["https://m3-atlas-example.test"],
};

it("resolves explicit IDs, normalized labels, then only known DNS hosts", () => {
  const known = ["nomad", "atlas", "atlas-dev", "bad!token"];
  expect(
    resolveFleetixHostForPeer(
      peer,
      known,
      new Map([
        ["env-123", "explicit"],
        ["nomad", "atlas"],
      ]),
    ),
  ).toBe("explicit");
  expect(
    resolveFleetixHostForPeer(
      peer,
      known,
      new Map([
        ["env-123", "invalid!"],
        ["nomad", "atlas"],
      ]),
    ),
  ).toBe("atlas");
  expect(resolveFleetixHostForPeer(peer, known, new Map())).toBe("nomad");
  for (const [url, host] of [
    ["https://m3-atlas-example.test", "atlas"],
    ["https://canicode-atlas-dev-example.test", "atlas-dev"],
    ["https://nomad.tailnet.test", "nomad"],
    ["https://atlas", "atlas"],
    ["https://m3-atlasx-example.test", undefined],
    ["https://bad!token", undefined],
    ["not a URL", undefined],
  ] as const) {
    expect(
      resolveFleetixHostForPeer({ ...peer, label: "other", urls: [url] }, known, new Map()),
    ).toBe(host);
  }
});

it("ranks only authorized, eligible links and marks a recommendation without granting a claim", () => {
  const links = ["atlas", "spare", "unknown", "offline", "nomad"].map((label) => ({
    environmentId: label,
    label,
    urls: [],
  }));
  expect(rankLinkedEnvironments(links, snapshot, new Map())).toEqual([
    { link: links[4], host: snapshot.hosts.nomad, recommended: true },
    { link: links[0], host: snapshot.hosts.atlas, recommended: false },
  ]);
  expect(
    rankLinkedEnvironments(links.slice(0, 4), snapshot, new Map()).map(({ host }) => host.host),
  ).toEqual(["atlas"]);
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
const claim = { id: "claim-1", host: "nomad", holder: "remote-holder", stage: "pending" };
const input = {
  targetHost: "nomad",
  holder: claim.holder,
  idempotencyKey: "request",
  project: "example",
};
const release = [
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

const fixture = (env: NodeJS.ProcessEnv, grant: ProcessRunner.ProcessRunOutput = output(claim)) =>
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
                        return output(snapshot);
                      case "claim":
                        return grant;
                      case "heartbeat":
                        yield* Deferred.succeed(pulsed, undefined);
                        return output(claim);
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
    expect(yield* placement.resolveTargetHost(peer)).toBeUndefined();
    expect(yield* Effect.scoped(placement.acquireClaim(input))).toEqual(Option.none());
    expect(calls).toEqual([]);
  }),
);

it.effect("reads status, admits the requested host, renews and releases on scope close", () =>
  Effect.gen(function* () {
    const { placement, calls, pulsed } = yield* fixture({
      CANICODE_FLEETIX_PLACEMENT: "true",
      CANICODE_FLEETIX_CANIX_BIN: "/bin/canix-fixture",
      CANICODE_FLEETIX_CLAIM_TTL_SECS: "25",
      CANICODE_FLEETIX_CLAIM_MEMORY: "4GiB",
    });
    expect(yield* placement.resolveTargetHost(peer)).toBe("nomad");
    expect(calls[0]).toMatchObject({
      args: ["--output", "json", "host", "compute", "status"],
      timeout: "5 seconds",
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        expect(yield* placement.acquireClaim(input)).toEqual(Option.some(claim));
        expect(calls[1]).toMatchObject({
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
        expect(calls).toHaveLength(2);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pulsed);
        expect(calls[2]?.args).toEqual([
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
      }),
    );
    expect(calls[3]).toMatchObject({ args: release, timeout: "10 seconds" });
    yield* TestClock.adjust("10 seconds");
    expect(calls).toHaveLength(4);
  }),
);

it.effect("refuses busy and malformed claims without starting a heartbeat", () =>
  Effect.gen(function* () {
    for (const grant of [output(null, 1), { ...output(null), stdout: "invalid JSON" }]) {
      const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" }, grant);
      expect(yield* Effect.flip(Effect.scoped(placement.acquireClaim(input)))).toMatchObject({
        _tag: "FleetixPlacementBusyError",
        targetHost: "nomad",
      });
      expect(calls.map(({ args }) => args[4])).toEqual(["claim"]);
    }
  }),
);

it.effect("releases a mismatched grant before failing admission", () =>
  Effect.gen(function* () {
    const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" });
    yield* Effect.scoped(
      Effect.gen(function* () {
        expect(
          yield* Effect.flip(placement.acquireClaim({ ...input, targetHost: "other" })),
        ).toMatchObject({
          _tag: "FleetixPlacementBusyError",
          targetHost: "other",
          reason: "Hub granted nomad instead.",
        });
        expect(calls[0]?.args.slice(-2)).toEqual(["--prefer", "other"]);
        expect(calls[1]?.args).toEqual(release);
      }),
    );
    expect(calls).toHaveLength(2);
  }),
);

it.effect("releases an admitted claim when the scoped caller is interrupted", () =>
  Effect.gen(function* () {
    const { placement, calls } = yield* fixture({ CANICODE_FLEETIX_PLACEMENT: "1" });
    const acquired = yield* Deferred.make<void>();
    const fiber = yield* Effect.scoped(
      placement
        .acquireClaim(input)
        .pipe(Effect.andThen(Deferred.succeed(acquired, undefined)), Effect.andThen(Effect.never)),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(acquired);
    yield* Fiber.interrupt(fiber);
    expect(calls.map(({ args }) => args[4])).toEqual(["claim", "release"]);
    expect(calls[1]?.args).toEqual(release);
  }),
);
