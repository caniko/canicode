import {
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DeviceError,
  type DeviceSession,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import { SecureRandom } from "effect/crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as NodeNet from "node:net";

import {
  AndroidShareSanitizedReason,
  type AndroidShareAdvertisedState,
  type AndroidShareLifecycleState,
  type AndroidShareReservationId,
} from "../../../../packages/contracts/src/androidShare.ts";
import { ServerConfig } from "../config.ts";
import { ProcessRunner } from "../processRunner.ts";
import * as Queue from "./AndroidShareQueue.ts";
import {
  AndroidShareQueueService,
  AndroidShareDeviceUnavailableError,
  type AndroidShareCloseReason,
  type AndroidShareDeviceHost as HostContract,
  type AndroidShareQueueServiceShape,
  type AndroidShareReservation,
  type AndroidShareTransportSession,
} from "./androidShareContracts.ts";
import { DeviceHostError, type DeviceHostAgentReady, type DeviceHostReady } from "./DeviceHost.ts";
import * as LocalDeviceHost from "./LocalDeviceHost.ts";

type Options = Pick<Queue.Options, "policy" | "threadProjectRoot"> & {
  readonly disabledReason?: Effect.Effect<string | null>;
};

type Connection = {
  readonly session: AndroidShareTransportSession;
  readonly reservation: AndroidShareReservation;
  readonly signal: AbortSignal;
};

type Connect = (input: Connection) => Effect.Effect<DeviceHostAgentReady, DeviceError, Scope.Scope>;

// Configured SSH and Simlock ids never contain a colon. A misconfigured peer must
// not shadow an existing host (including the local host) even while disabled.
export const hostId = "android-share:phone";

const isSafeReason = Schema.is(AndroidShareSanitizedReason);
const unavailable = (hostId: string, reason = "A live reservation for this thread is required.") =>
  new DeviceHostUnavailableError({ hostId, reason });

// The stock launcher reads a daemon URL from its config on every invocation. Give each
// reservation its own loopback connection, not the reusable local daemon's credentials.
// Closing the listener alone would leave established (including recording) sockets alive.
const bindDaemon = Effect.fn("AndroidShareDeviceHost.bindDaemon")(function* (
  baseUrl: string,
  signal: AbortSignal,
  valid: () => boolean,
) {
  const port = Number(new URL(baseUrl).port);
  const clients = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((client) => {
    if (!valid()) return client.destroy();
    const upstream = NodeNet.connect(port, "127.0.0.1");
    clients.add(client);
    clients.add(upstream);
    const close = () => {
      clients.delete(upstream);
      clients.delete(client);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", close).once("close", close);
    upstream.on("error", close).once("close", close);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  const stop = () => {
    if (server.listening) server.close();
    for (const client of clients) client.destroy();
  };
  signal.addEventListener("abort", stop, { once: true });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      signal.removeEventListener("abort", stop);
      stop();
    }),
  );
  return yield* Effect.callback<string, DeviceHostUnavailableError>((resume) => {
    server.on("error", () => {
      stop();
      resume(Effect.fail(unavailable(hostId)));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (signal.aborted || !address || typeof address === "string") {
        stop();
        return resume(Effect.fail(unavailable(hostId)));
      }
      resume(Effect.succeed(`http://127.0.0.1:${address.port}`));
    });
  });
});

// Never `adb connect` on the normal local host: it would rediscover the relay as a
// second, unguarded phone. Reuse its hub, agent and command implementations in a private
// state directory with a distinct ADB server. Thread 2 accepts just one ADB connection.
const localConnector = Effect.gen(function* () {
  const services =
    yield* Effect.context<Effect.Services<ReturnType<typeof LocalDeviceHost.make>>>();
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const env = yield* HostProcess.Environment;
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  const command = sdk ? path.join(sdk, "platform-tools", "adb") : "adb";
  const connect: Connect = Effect.fn("AndroidShareDeviceHost.connect")(
    function* ({ session }) {
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "android-share-" });
      const serial = session.adbEndpoint.serial;
      const environment = {
        ...env,
        ADB_SERVER_SOCKET: `localfilesystem:${path.join(stateDir, "adb.sock")}`,
        ADB_MDNS_AUTO_CONNECT: "0",
        ANDROID_SERIAL: serial,
        AGENT_DEVICE_DAEMON_BASE_URL: "",
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: "",
      };
      const adb = (...args: string[]) =>
        runner.run({ command, args, env: environment, timeout: "10 seconds" });
      const local = yield* LocalDeviceHost.make().pipe(
        Effect.provide(Context.omit(Scope.Scope, ServerConfig, HostProcess.Environment)(services)),
        Effect.provideService(ServerConfig, { ...config, stateDir }),
        Effect.provideService(HostProcess.Environment, environment),
      );
      yield* Effect.addFinalizer(() => adb("kill-server").pipe(Effect.ignore));
      yield* adb("connect", serial);
      const status = yield* adb("-s", serial, "get-state");
      if (status.code !== 0 || status.stdout.trim() !== "device")
        return yield* unavailable(session.deviceId);
      const ready = yield* local.ensureAgentReady(() => Effect.void);
      return {
        ...ready,
        agentDevice: ready.agentDevice ? { ...ready.agentDevice, stateDir } : null,
      };
    },
    (effect, { session }) =>
      effect.pipe(
        Effect.mapError(() =>
          unavailable(session.deviceId, "Could not connect to the shared phone."),
        ),
      ),
  );
  return connect;
});

interface Live {
  readonly session: AndroidShareTransportSession;
  readonly approvalId: string;
  readonly scope: Scope.Closeable;
  readonly revocation: Scope.Closeable;
  opening?: boolean;
  readonly ended: Deferred.Deferred<void>;
  reservation?: AndroidShareReservation;
  ready?: DeviceHostAgentReady;
}

type Target = {
  readonly deviceId: string;
  readonly threadId?: ThreadId | undefined;
  readonly reservationId?: AndroidShareReservationId | undefined;
};

export interface Binding {
  readonly reservation: AndroidShareReservation;
  readonly serial: string;
  readonly ready: DeviceHostAgentReady;
  readonly invalidated: Effect.Effect<void>;
  readonly valid: () => boolean;
}

// Carry the generation through the existing DeviceTarget wire fields. The handle
// identifies the reservation, not the caller: the owner is checked separately.
export const handle = (reservation: Pick<AndroidShareReservation, "deviceId" | "reservationId">) =>
  `${reservation.deviceId}:${reservation.reservationId}`;

export interface Service extends HostContract {
  readonly queue: AndroidShareQueueServiceShape;
  readonly open: (
    target: Target & { threadId: ThreadId },
    workspaceRoot?: string,
  ) => Effect.Effect<AndroidShareReservation, DeviceError>;
  readonly release: (session: DeviceSession) => Effect.Effect<void, DeviceHostUnavailableError>;
  readonly use: <A, E, R>(
    target: Target,
    run: (binding: Binding) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | DeviceHostUnavailableError, R>;
  readonly view: () => AndroidShareAdvertisedState;
}

export const make = Effect.fn("AndroidShareDeviceHost.make")(function* (
  { policy, threadProjectRoot, disabledReason = Effect.succeed(null) }: Options,
  connect: Connect,
) {
  const id = policy.peerId;
  const label = policy.model;
  const scope = yield* Scope.Scope;
  const clock = yield* Clock.Clock;
  const changes = yield* PubSub.unbounded<ReadonlyArray<AndroidShareAdvertisedState>>();
  const lock = yield* Semaphore.make(1);
  // SQLite release verifies that the approval is still current. Keep that identity
  // until the transaction commits, independently of access to the revoked transport.
  let releasing: Live | undefined;
  let live: Live | undefined;
  let lifecycle: AndroidShareLifecycleState = "not_sharing";
  let blockers: AndroidShareAdvertisedState["eligibilityBlockers"] = [];
  let disabled: string | null = null;
  let statusReason: string | null = null;
  let waiting: AndroidShareAdvertisedState["queue"] = [];
  const queue = yield* Queue.make({
    policy,
    threadProjectRoot,
    activeShare: (deviceId) => {
      const approval = live ?? releasing;
      return deviceId === id && approval
        ? { approvalId: approval.approvalId, expiresAt: approval.session.expiresAt }
        : null;
    },
  });
  const safeReason = (reason: string | null) =>
    reason === null || isSafeReason(reason) ? reason : "Android sharing is unavailable.";
  const snapshot = (): AndroidShareAdvertisedState => {
    const now = clock.currentTimeMillisUnsafe();
    // A SQL operation can finish after the deadline but before the timer runs.
    const elapsed = live && Date.parse(live.session.expiresAt) <= now;
    const reservation = elapsed ? undefined : live?.reservation;
    const head = waiting[0];
    const offered =
      lifecycle === "reserved" && head?.claimExpiresAt && Date.parse(head.claimExpiresAt) > now;
    const owner = reservation?.threadId ?? (offered ? head.threadId : null);
    return {
      deviceId: id,
      policy: {
        origin: policy.origin,
        projectLabel: policy.projectLabel,
        model: label,
        sessionDurationSeconds: policy.sessionDurationSeconds,
        enabled: disabled === null,
        disabledReason: disabled,
      },
      lifecycleState: elapsed
        ? "interrupted"
        : lifecycle === "reserved" && !offered
          ? "ready"
          : lifecycle,
      activeSessionExpiresAt:
        elapsed || lifecycle === "pairing" ? null : (live?.session.expiresAt ?? null),
      eligibilityBlockers: blockers,
      owner: owner ? { threadId: owner, threadLabel: null } : null,
      reservation: reservation
        ? {
            reservationId: reservation.reservationId,
            threadId: reservation.threadId,
            claimedAt: reservation.claimedAt,
            expiresAt: reservation.expiresAt,
            revokedAt: null,
          }
        : null,
      queue:
        !offered && head?.claimExpiresAt
          ? waiting.map((entry) => ({ ...entry, claimExpiresAt: null }))
          : waiting,
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    };
  };
  let view = snapshot();
  const publish = Effect.suspend(() => {
    view = snapshot();
    return PubSub.publish(changes, [view]).pipe(Effect.as(view));
  });
  const transition = (next: AndroidShareLifecycleState) =>
    Effect.suspend(() => {
      lifecycle = next;
      return publish;
    });
  const readQueue = Effect.gen(function* () {
    const current = live;
    const result = yield* queue.getSnapshot({ deviceId: id });
    if (current !== live) return null;
    waiting = result.queue.map(({ threadId, requestedAt, claimExpiresAt }, index) => ({
      threadId,
      requestedAt,
      position: index + 1,
      claimExpiresAt,
    }));
    if (current && !current.reservation)
      lifecycle = result.offeredReservationId ? "reserved" : "ready";
    return result;
  });
  const expired = (current: Live, now: number) =>
    Date.parse(current.reservation?.expiresAt ?? current.session.expiresAt) <= now;

  // Revoke before waiting for SQLite, a broker lock, or any helper to exit. Nothing from
  // an old approval can run again, even if the same thread later reopens this phone.
  const finish = Effect.fn("AndroidShareDeviceHost.finish")(function* (
    reason: AndroidShareCloseReason,
    expected: Live,
  ) {
    const current = live;
    if (!current || expected !== current) return;
    const released = reason === "released" || reason === "thread_settled";
    if (released) releasing = current;
    live = undefined;
    yield* Scope.close(current.revocation, Exit.void);
    Deferred.doneUnsafe(current.ended, Effect.void);
    waiting = waiting.map((entry) => ({ ...entry, claimExpiresAt: null }));
    yield* transition(released ? "released" : "interrupted");
    yield* current.session.close(reason);
    if (!released) yield* transition("cleanup_required");
    const cleanup = lock.withPermit(
      Effect.gen(function* () {
        const owner = current.reservation;
        const revoked =
          owner && released
            ? {
                revokedReservation: yield* queue.release({ ...owner, reason }),
                clearedClaimEntry: null,
              }
            : owner
              ? yield* queue.requeueInterrupted(owner)
              : yield* queue.revokeDevice({ deviceId: id, reason });
        yield* readQueue;
        return revoked;
      }),
    );
    const [result] = yield* Effect.all(
      [Effect.result(cleanup), Scope.close(current.scope, Exit.void)],
      { concurrency: 2 },
    );
    releasing = undefined;
    yield* transition(result._tag === "Failure" ? "cleanup_required" : "not_sharing");
    return result;
  }, Effect.uninterruptible);
  const end = (reason: AndroidShareCloseReason, expected?: Live) =>
    Effect.suspend(() => {
      const current = expected ?? live;
      if (current) return finish(reason, current).pipe(Effect.asVoid);
      return lifecycle === "pairing" ? transition("not_sharing").pipe(Effect.asVoid) : Effect.void;
    });

  const refresh = Effect.gen(function* () {
    const reason = safeReason(yield* disabledReason) ?? statusReason;
    const current = live;
    if (current && (reason || expired(current, yield* Clock.currentTimeMillis))) {
      yield* end(reason ? "eligibility_lost" : "expired", current);
    }
    disabled = reason;
    const invalid = yield* lock.withPermit(
      Effect.gen(function* () {
        const result = yield* Effect.result(readQueue);
        return (
          result._tag === "Failure" ||
          current?.reservation?.reservationId !== result.success?.reservation?.reservationId
        );
      }),
    );
    if (current && current === live && invalid) {
      yield* end("session_invalidated", current);
    }
    return yield* publish;
  });
  const attachTransportSession: HostContract["attachTransportSession"] = Effect.fn(
    "AndroidShareDeviceHost.attachTransportSession",
  )(function* (incoming, session) {
    const reason = safeReason(yield* disabledReason) ?? statusReason;
    const now = yield* Clock.currentTimeMillis;
    const endpoint = session.adbEndpoint;
    const deadline = Date.parse(session.expiresAt);
    if (
      live ||
      (lifecycle !== "not_sharing" && lifecycle !== "pairing") ||
      reason ||
      blockers.length ||
      session.deviceId !== id ||
      !session.proofKeyThumbprint.trim() ||
      session.peerIp !== policy.phoneAddress ||
      !Equal.equals(policy, incoming) ||
      !(deadline > now && deadline <= now + policy.sessionDurationSeconds * 1000) ||
      !Number.isInteger(endpoint.port) ||
      endpoint.port < 1 ||
      endpoint.port > 65535 ||
      !(
        (endpoint.host === "127.0.0.1" && endpoint.serial === `127.0.0.1:${endpoint.port}`) ||
        (endpoint.host === "::1" && endpoint.serial === `[::1]:${endpoint.port}`)
      )
    ) {
      return yield* new DeviceHostError({
        hostId: id,
        step: "admitting Android share",
        cause: "Invalid or unavailable share.",
      });
    }
    disabled = null;
    const pairing = lifecycle === "not_sharing";
    const current: Live = {
      session,
      approvalId: SecureRandom.uuidV4Unsafe(),
      scope: yield* Scope.make(),
      ended: Deferred.makeUnsafe<void>(),
      revocation: yield* Scope.make(),
    };
    live = current;
    if (pairing) yield* transition("pairing");
    if (live !== current) return;
    yield* transition("ready");
    yield* Deferred.await(current.ended).pipe(
      Effect.timeoutOrElse({ duration: deadline - now, orElse: () => end("expired", current) }),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
  }, Effect.uninterruptible);

  const updateShareStatus: HostContract["updateShareStatus"] = Effect.fn(
    "AndroidShareDeviceHost.updateShareStatus",
  )(function* (input) {
    if (input.deviceId !== id) return null;
    const next = input.lifecycleState;
    const reason = safeReason(input.disabledReason ?? null);
    if (
      live &&
      (input.eligibilityBlockers.length ||
        reason ||
        next === "interrupted" ||
        next === "cleanup_required" ||
        next === "not_sharing")
    ) {
      yield* end("eligibility_lost");
    } else if (
      next === "pairing" &&
      lifecycle === "not_sharing" &&
      !reason &&
      !input.eligibilityBlockers.length
    ) {
      lifecycle = "pairing";
    } else if (next === "not_sharing" && lifecycle === "pairing") {
      lifecycle = next;
    } else if (next !== lifecycle) return null;
    blockers = [...new Set(input.eligibilityBlockers)];
    statusReason = reason;
    return yield* refresh;
  });

  const authorize = Effect.fnUntraced(function* (target: Target) {
    const current = live;
    const reservation = current?.reservation;
    if (
      !current?.ready ||
      !reservation ||
      target.deviceId !== handle(reservation) ||
      reservation.threadId !== target.threadId ||
      (target.reservationId !== undefined && reservation.reservationId !== target.reservationId)
    ) {
      return yield* unavailable(id);
    }
    const root = yield* threadProjectRoot(reservation.threadId);
    const owner = yield* queue.getActiveReservation(id).pipe(Effect.orElseSucceed(() => null));
    if (
      root !== policy.projectRoot ||
      owner?.reservationId !== reservation.reservationId ||
      (yield* disabledReason) !== null ||
      expired(current, yield* Clock.currentTimeMillis) ||
      current !== live
    ) {
      yield* end("session_invalidated", current);
      return yield* unavailable(id);
    }
    return {
      reservation,
      ready: current.ready,
      serial: current.session.adbEndpoint.serial,
      invalidated: Deferred.await(current.ended),
      valid: () => live === current && !expired(current, clock.currentTimeMillisUnsafe()),
    } satisfies Binding;
  });
  const use = Effect.fn("AndroidShareDeviceHost.use")(function* <A, E, R>(
    target: Target,
    run: (binding: Binding) => Effect.Effect<A, E, R>,
  ) {
    const binding = yield* authorize(target);
    const result = yield* Effect.raceFirst(
      Effect.suspend<A, E | DeviceHostUnavailableError, R>(() =>
        binding.valid() ? run(binding) : Effect.fail(unavailable(id)),
      ),
      binding.invalidated.pipe(Effect.andThen(Effect.fail(unavailable(id)))),
    );
    if (!binding.valid()) return yield* unavailable(id);
    return result;
  });
  const open = Effect.fn("AndroidShareDeviceHost.open")(function* (
    target: Target & { threadId: ThreadId },
    workspaceRoot: string | undefined,
  ) {
    const current = live;
    if (
      !current ||
      (workspaceRoot !== undefined && workspaceRoot !== policy.projectRoot) ||
      (yield* threadProjectRoot(target.threadId)) !== policy.projectRoot
    )
      return yield* unavailable(id);
    if (current.ready) return (yield* authorize(target)).reservation;
    if (
      target.deviceId !== id &&
      (!current.reservation || target.deviceId !== handle(current.reservation))
    )
      return yield* unavailable(id);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const reservation = yield* lock
          .withPermit(
            Effect.gen(function* () {
              if (current !== live || current.opening || current.ready)
                return yield* unavailable(id);
              if (current.reservation) {
                if (
                  current.reservation.threadId !== target.threadId ||
                  (target.reservationId !== undefined &&
                    target.reservationId !== current.reservation.reservationId)
                )
                  return yield* unavailable(id);
                current.opening = true;
                return current.reservation;
              }
              const offer = yield* readQueue;
              if (
                !offer?.offeredReservationId ||
                offer.queue[0]?.threadId !== target.threadId ||
                (target.reservationId !== undefined &&
                  offer.offeredReservationId !== target.reservationId)
              ) {
                return yield* unavailable(
                  id,
                  "No matching outstanding phone offer. Use device_wait first.",
                );
              }
              yield* publish;
              const claimed = yield* queue.claimReservation({
                deviceId: id,
                threadId: target.threadId,
                reservationId: offer.offeredReservationId,
              });
              if (current !== live) return yield* unavailable(id);
              current.opening = true;
              current.reservation = claimed;
              waiting = waiting.slice(1).map((entry, index) => ({ ...entry, position: index + 1 }));
              yield* transition("in_use");
              return claimed;
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              error._tag === "DeviceHostUnavailableError" ? error : unavailable(id),
            ),
          );
        return yield* Effect.gen(function* () {
          const signal = yield* Effect.abortSignal.pipe(
            Effect.provideService(Scope.Scope, current.revocation),
          );
          const start = connect({ session: current.session, reservation, signal }).pipe(
            Effect.flatMap((ready) =>
              Effect.gen(function* () {
                if (!ready.agentDevice) return yield* unavailable(id);
                const baseUrl = yield* bindDaemon(
                  ready.agentDevice.baseUrl,
                  signal,
                  () => live === current && !expired(current, clock.currentTimeMillisUnsafe()),
                );
                return { ...ready, agentDevice: { ...ready.agentDevice, baseUrl } };
              }),
            ),
            Effect.provideService(Scope.Scope, current.scope),
            Effect.forkIn(current.scope),
            Effect.flatMap(Fiber.join),
          );
          current.ready = yield* Effect.raceFirst(
            start,
            Deferred.await(current.ended).pipe(Effect.andThen(Effect.fail(unavailable(id)))),
          );
          return (yield* authorize({ ...target, deviceId: handle(reservation) })).reservation;
        }).pipe(
          restore,
          Effect.onError(() => end("transport_closed", current)),
        );
      }),
    );
  });
  const release = (session: DeviceSession) =>
    Effect.suspend(() => {
      const owner = live?.reservation;
      return owner && session.threadId === owner.threadId && session.deviceId === handle(owner)
        ? end("released", live)
        : Effect.fail(unavailable(id));
    });
  const listAdvertisedStates = refresh.pipe(Effect.map((state) => [state]));
  const observe = <A, E>(operation: Effect.Effect<A, E>) =>
    operation.pipe(Effect.tap(() => refresh));
  const scheduler: AndroidShareQueueServiceShape = {
    getActiveReservation: queue.getActiveReservation,
    listQueue: queue.listQueue,
    enqueue: (input) => observe(queue.enqueue(input)),
    cancel: (input) => observe(queue.cancel(input)),
    promoteNext: (input) => observe(queue.promoteNext(input)),
    sweepExpiredClaims: (input) => observe(queue.sweepExpiredClaims(input)),
    claim: (input) =>
      lock
        .withPermit(
          Effect.gen(function* () {
            const current = live;
            const claimed = yield* queue.claim(input);
            if (!current || current !== live)
              return yield* new AndroidShareDeviceUnavailableError({
                deviceId: input.deviceId,
                lifecycleState: "interrupted",
                reason: "Sharing session changed.",
              });
            current.reservation = claimed;
            lifecycle = "in_use";
            yield* readQueue;
            yield* publish;
            return claimed;
          }),
        )
        .pipe(Effect.uninterruptible),
    release: Effect.fn("AndroidShareDeviceHost.releaseClaim")(function* (input) {
      const current = live;
      const owner = current?.reservation;
      if (
        !current ||
        !owner ||
        input.deviceId !== id ||
        input.threadId !== owner.threadId ||
        (input.reservationId !== undefined && input.reservationId !== owner.reservationId)
      )
        return null;
      const result = yield* finish(input.reason, current);
      if (result?._tag === "Failure") return yield* result.failure;
      return result?.success.revokedReservation ?? null;
    }),
    revokeDevice: Effect.fn("AndroidShareDeviceHost.revokeDevice")(function* (input) {
      const result = live && input.deviceId === id ? yield* finish(input.reason, live) : undefined;
      if (!result) return yield* queue.revokeDevice(input);
      if (result._tag === "Failure") return yield* result.failure;
      return result.success;
    }),
  };
  const inventory = Effect.sync(() => ({
    id: live?.reservation ? handle(live.reservation) : id,
    name: label,
    version: "Android",
    physical: true,
    platform: "android" as const,
    booted: !!live,
  }));
  const denied = () =>
    Effect.fail(
      new DeviceOperationError({
        operation: "access shared phone",
        reason: "hub_rejected",
        cause: "Unbound device operation.",
      }),
    );
  // Public readiness is discovery-only. Only use() passes the private hub to the broker.
  const discovery: DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "" },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run: () => Effect.succeed({ code: 1, stdout: "", stderr: "Unbound device operation." }),
    upstream: () => Effect.succeed(null),
    devices: {
      endsDevices: true,
      list: Effect.map(inventory, (device) => ({
        devices: [device],
        detail: disabled ?? undefined,
      })),
      attach: denied,
      boot: denied,
      shutdown: denied,
      screenshot: denied,
    },
  };
  const stop = end("server_shutdown");
  yield* Effect.addFinalizer(() => stop);
  const host: HostContract = {
    id: hostId,
    label,
    hostKind: "android_share",
    summary: Effect.sync(() => ({
      id: hostId,
      label,
      kind: "local",
      platforms: [{ platform: "android", available: disabled === null }],
      hubInstalled: !!live?.ready,
      agentDeviceInstalled: !!live?.ready?.agentDevice,
    })),
    platformAvailability: (platform) =>
      Effect.sync(() => ({ platform, available: platform === "android" && !disabled })),
    current: Effect.succeed(discovery),
    ensureReady: () => Effect.succeed(discovery),
    ensureAgentReady: () => Effect.succeed({ ...discovery, agentDevice: null }),
    stop,
    stopAgent: end("eligibility_lost"),
    activePolicy: (deviceId) => Effect.succeed(deviceId === id ? policy : null),
    activeSession: (deviceId) =>
      Effect.sync(() => (deviceId === id ? (live?.session ?? null) : null)),
    attachTransportSession,
    detachTransportSession: (deviceId, reason) => (deviceId === id ? end(reason) : Effect.void),
    advertisedState: (deviceId) => (deviceId === id ? refresh : Effect.succeed(null)),
    listAdvertisedStates,
    subscribeAdvertisedStates: Stream.fromPubSub(changes),
    updateShareStatus,
  };
  return { ...host, queue: scheduler, open, release, use, view: () => view } satisfies Service;
});

export class AndroidShareDeviceHost extends Context.Service<AndroidShareDeviceHost, Service>()(
  "t3/device/AndroidShareDeviceHost",
) {}

export const layer = (options: Options) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const host = yield* make(options, yield* localConnector);
      return Context.make(AndroidShareDeviceHost, host).pipe(
        Context.add(AndroidShareQueueService, host.queue),
      );
    }),
  );
