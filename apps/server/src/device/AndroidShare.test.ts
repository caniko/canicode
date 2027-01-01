import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { describe, expect, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as NodeNet from "node:net";

import { AndroidShareAdvertisedState } from "../../../../packages/contracts/src/androidShare.ts";
import * as ServerActivity from "../background/ServerActivity.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { make } from "./AndroidShare.ts";
import type {
  AndroidShareCloseReason,
  AndroidShareTransportSession,
} from "./androidShareContracts.ts";

const policy = {
  peerId: "phone",
  phoneAddress: "10.20.1.3",
  proxyAddress: "10.20.1.1",
  serverAddress: "10.20.1.2",
  origin: "https://phone.example",
  projectRoot: "/private/project",
  projectLabel: "Workspace",
  model: "Phone",
  sessionDurationSeconds: 60,
};
const consent = { enableDeviceSupport: true, enableAgentDeviceAccess: true };
const isAdvertisedState = Schema.is(AndroidShareAdvertisedState);

describe("AndroidShare policy", () => {
  it.effect("leaves the feature absent without probing tools when unset", () =>
    Effect.gen(function* () {
      const share = yield* make({
        environment: {},
        checkPlatformTools: Effect.die("unexpected probe"),
      }).pipe(Effect.provide(ServerSettingsService.layerTest()));
      expect(share.policy).toBeNull();
      expect(yield* share.disabledReason).toBeNull();
      expect(yield* share.advertisedState).toBeNull();
    }),
  );

  it.effect("rejects malformed, invalid and unknown fields without disclosing input", () =>
    Effect.gen(function* () {
      for (const raw of [
        "",
        "{private",
        JSON.stringify({ ...policy, origin: "http://private" }),
        JSON.stringify({ ...policy, port: 5555 }),
      ]) {
        const share = yield* make({
          environment: { CANICODE_ANDROID_SHARE_POLICY: raw },
          checkPlatformTools: Effect.die("unexpected probe"),
        });
        expect(share.policy).toBeNull();
        expect(yield* share.disabledReason).toBe("Invalid Android sharing policy.");
      }
    }).pipe(Effect.provide(ServerSettingsService.layerTest(consent))),
  );

  it.effect("disables only sharing for a missing SDK, either consent, or a host collision", () =>
    Effect.gen(function* () {
      const settings = {
        ...consent,
        deviceHosts: [{ id: "nomad", label: "Nomad", target: "nomad", kind: "ssh" as const }],
      };
      for (const [peerId, overrides, hasSdk, reason] of [
        ["local", {}, true, /host ID/],
        ["nomad", {}, true, /host ID/],
        ["phone", { enableDeviceSupport: false }, true, /must both/],
        ["phone", { enableAgentDeviceAccess: false }, true, /must both/],
        ["phone", {}, false, /Platform-Tools/],
      ] as const) {
        const share = yield* make({
          environment: {
            CANICODE_ANDROID_SHARE_POLICY: JSON.stringify({ ...policy, peerId }),
            ANDROID_HOME: "/nonexistent/private/sdk",
          },
          ...(hasSdk ? { checkPlatformTools: Effect.succeed(true) } : {}),
        }).pipe(Effect.provide(ServerSettingsService.layerTest({ ...settings, ...overrides })));
        const state = yield* share.advertisedState;
        expect(state?.policy.enabled).toBe(false);
        expect(state?.policy.disabledReason).toMatch(reason);
        expect(state?.lifecycleState).toBe("not_sharing");
        expect(JSON.stringify(state)).not.toMatch(/private|10\.20\./);
        expect(isAdvertisedState(state)).toBe(true);
      }
    }),
  );
});

const open = Effect.fnUntraced(function* (grantMs: number) {
  const attached = yield* Deferred.make<AndroidShareTransportSession>();
  const consentLost = yield* Deferred.make<void>();
  const settings = yield* ServerSettingsService.pipe(
    Effect.provide(ServerSettingsService.layerTest(consent)),
  );
  const current = yield* settings.getSettings;
  const reasons: AndroidShareCloseReason[] = [];
  const share = yield* make({
    environment: { CANICODE_ANDROID_SHARE_POLICY: JSON.stringify(policy) },
    checkPlatformTools: Effect.succeed(true),
    host: {
      attachTransportSession: (_, session) =>
        Deferred.succeed(attached, session).pipe(Effect.asVoid),
      detachTransportSession: (_, reason) =>
        Effect.sync(() => {
          reasons.push(reason);
        }),
    },
  }).pipe(
    Effect.provideService(ServerSettingsService, {
      ...settings,
      subscribeChanges: Effect.succeed(
        Stream.fromEffect(
          Deferred.await(consentLost).pipe(
            Effect.as({ ...current, enableAgentDeviceAccess: false }),
          ),
        ),
      ),
    }),
  );
  const activity = yield* ServerActivity.make;
  let holds = 0;
  const connection = new NodeNet.Socket();
  const waiting = yield* Deferred.make<void>();
  let blocked = true;
  Object.defineProperty(connection, "writableNeedDrain", {
    get() {
      if (blocked) Deferred.doneUnsafe(waiting, Effect.void);
      return blocked;
    },
  });
  const next = yield* Deferred.make<void>();
  const writes: Uint8Array[] = [];
  const phone = Socket.make({
    reader: Effect.succeed({ pull: Effect.never, upgrade: Socket.SocketUpgradeError.unsupported }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.sync(() => {
          if (chunk instanceof Uint8Array) writes.push(chunk);
          if (writes.length === 2) Deferred.doneUnsafe(next, Effect.void);
        }),
      writeAll: () => Effect.die("unexpected batch"),
    }),
  });
  const fiber = yield* share
    .serve({
      connection,
      upgrade: Effect.succeed(phone),
      sessionId: AuthSessionId.make("phone-session"),
      proofKeyThumbprint: "phone-key",
      invalidated: Effect.never,
      expiresAtMs: (yield* Clock.currentTimeMillis) + grantMs,
    })
    .pipe(
      Effect.provideService(ServerActivity.ServerActivity, {
        ...activity,
        acquire: () => {
          holds++;
          return () => {
            holds--;
          };
        },
      }),
      Effect.forkScoped,
    );
  const session = yield* Effect.raceFirst(
    Deferred.await(attached),
    Fiber.join(fiber).pipe(Effect.flatMap((status) => Effect.die(`Not attached: ${status}`))),
  );
  const closed = Effect.gen(function* () {
    yield* Fiber.join(fiber);
    expect(holds).toBe(0);
    expect(connection.destroyed).toBe(true);
    expect(connection.listenerCount("drain")).toBe(0);
    expect(yield* share.activeSession).toBeNull();
    expect((yield* share.advertisedState)?.lifecycleState).toBe("not_sharing");
    const retry = yield* NodeSocket.makeNet(session.adbEndpoint);
    expect(yield* Effect.isFailure(retry.reader)).toBe(true);
    return reasons;
  });
  expect(holds).toBe(1);
  expect((yield* share.advertisedState)?.lifecycleState).toBe("ready");
  return {
    session,
    consentLost,
    closed,
    waiting,
    writes,
    next,
    drain: () => {
      blocked = false;
      connection.emit("drain");
    },
  };
});

describe("AndroidShare lifetime", () => {
  it.effect("cancels stalled upgrades without holding activity or blocking the next share", () =>
    Effect.gen(function* () {
      const share = yield* make({
        environment: { CANICODE_ANDROID_SHARE_POLICY: JSON.stringify(policy) },
        checkPlatformTools: Effect.succeed(true),
      }).pipe(Effect.provide(ServerSettingsService.layerTest(consent)));
      const activity = yield* ServerActivity.make;
      let acquisitions = 0;
      for (const cause of ["stop", "invalidation", "expiry", "disconnect"] as const) {
        const connection = new NodeNet.Socket();
        const upgrading = yield* Deferred.make<void>();
        const revoked = yield* Deferred.make<void>();
        const fiber = yield* share
          .serve({
            connection,
            upgrade: Deferred.succeed(upgrading, undefined).pipe(Effect.andThen(Effect.never)),
            sessionId: AuthSessionId.make("pending"),
            proofKeyThumbprint: "phone-key",
            invalidated: Deferred.await(revoked),
            expiresAtMs: (yield* Clock.currentTimeMillis) + 1000,
          })
          .pipe(
            Effect.provideService(ServerActivity.ServerActivity, {
              ...activity,
              acquire: () => {
                acquisitions++;
                return activity.acquire();
              },
            }),
            Effect.forkScoped,
          );
        const admission = yield* Effect.raceFirst(Deferred.await(upgrading), Fiber.join(fiber));
        expect(admission).toBeUndefined();
        expect((yield* share.advertisedState)?.lifecycleState).toBe("not_sharing");
        switch (cause) {
          case "stop":
            yield* share.stop("user_revoked");
            break;
          case "invalidation":
            yield* Deferred.succeed(revoked, undefined);
            break;
          case "expiry":
            yield* TestClock.adjust(1000);
            break;
          case "disconnect":
            connection.destroy();
            break;
        }
        expect(yield* Fiber.join(fiber)).toBe("closed");
        expect(connection.destroyed).toBe(true);
        expect(connection.listenerCount("close")).toBe(0);
        expect(connection.listenerCount("error")).toBe(0);
        expect(acquisitions).toBe(0);
      }
    }),
  );

  it.effect("closes the unused listener and releases activity when consent is withdrawn", () =>
    Effect.gen(function* () {
      const { consentLost, closed } = yield* open(60000);
      yield* Deferred.succeed(consentLost, undefined);
      expect(yield* closed).toEqual(["eligibility_lost"]);
    }),
  );

  it.effect("bounds a local grant by policy, without renewing either deadline", () =>
    Effect.gen(function* () {
      for (const grant of [5000, 120000]) {
        const now = yield* Clock.currentTimeMillis;
        const { session, closed } = yield* open(grant);
        const duration = Math.min(grant, 60000);
        expect(Date.parse(session.expiresAt)).toBe(now + duration);
        yield* TestClock.adjust(duration);
        expect(yield* closed).toEqual(["expired"]);
      }
    }),
  );

  it.effect("stops pulling until drain and cancels a blocked write on explicit stop", () =>
    Effect.gen(function* () {
      for (const resume of [true, false]) {
        const { session, waiting, closed, writes, next, drain } = yield* open(60000);
        const tool = yield* NodeSocket.makeNet(session.adbEndpoint);
        yield* tool.reader;
        const writer = yield* tool.writer;
        const header = Buffer.alloc(24);
        header.write("CNXN");
        header.writeUInt32LE(~header.readUInt32LE() >>> 0, 20);
        yield* writer.write(header);
        yield* Deferred.await(waiting);
        const payload = Buffer.from("host::");
        yield* writer.write(payload);
        expect(writes).toEqual([header]);
        if (resume) {
          drain();
          yield* Deferred.await(next);
          expect(Buffer.concat(writes)).toEqual(Buffer.concat([header, payload]));
        }
        yield* session.close("user_revoked");
        yield* session.close("released");
        expect(yield* closed).toEqual(["user_revoked"]);
      }
    }),
  );
});
