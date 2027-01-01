import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  DeviceServiceState,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as NodeNet from "node:net";

import {
  AndroidShareAdvertisedState,
  type AndroidShareLifecycleState,
} from "../../../../packages/contracts/src/androidShare.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import migrate from "../persistence/Migrations/141_android_share_wait_queue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Phone from "./AndroidShareDeviceHost.ts";
import type { AndroidShareTransportSession } from "./androidShareContracts.ts";
import type { DeviceHost, DeviceHostAgentReady } from "./DeviceHost.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import * as DeviceService from "./DeviceService.ts";

const encodeState = Schema.encodeSync(DeviceServiceState);
const decodeState = Schema.decodeUnknownSync(DeviceServiceState);
const decodeShare = Schema.decodeUnknownSync(Schema.fromJsonString(AndroidShareAdvertisedState));
const isAdvertisedState = Schema.is(AndroidShareAdvertisedState);
const policy = {
  peerId: "phone",
  projectRoot: "/project/allowed",
  projectLabel: "Allowed",
  model: "Pixel",
  phoneAddress: "10.20.1.3",
  proxyAddress: "10.20.1.1",
  serverAddress: "10.20.1.2",
  origin: "https://phone.example",
  sessionDurationSeconds: 1800,
};
const deviceId = policy.peerId;
const owner = ThreadId.make("one");
const other = ThreadId.make("two");
const input = { hostId: Phone.hostId, deviceId, threadId: owner, platform: "android" as const };
const context = { workspaceRoot: policy.projectRoot };
const serial = "127.0.0.1:12345";
const png = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 73, 72, 68, 82, 0, 0, 0, 0, 0, 0, 0, 0, 73, 69, 78,
  68, 0, 0, 0, 0,
]);
const deps = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeCrypto.layer,
  ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
);

const fixture = Effect.fnUntraced(function* (
  options: {
    startup?: Effect.Effect<void>;
    capture?: Effect.Effect<Uint8Array>;
    bind?: Effect.Effect<void>;
    daemon?: string;
  } = {},
) {
  yield* migrate;
  const until = DateTime.formatIso(DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 600_000));
  const closed: string[] = [];
  const session: AndroidShareTransportSession = {
    deviceId,
    sessionId: AuthSessionId.make("session"),
    proofKeyThumbprint: "proof",
    peerIp: policy.phoneAddress,
    expiresAt: until,
    adbEndpoint: { host: "127.0.0.1", port: 12345, serial },
    close: (reason) =>
      Effect.sync(() => {
        closed.push(reason);
      }),
  };
  const commands: string[][] = [];
  const targets: string[] = [];
  const connections: AbortSignal[] = [];
  const configs = new Map<string, string>();
  const launchers = new Map<string, readonly string[]>();
  const roots = new Map<ThreadId, string>();
  const ready: DeviceHostAgentReady = {
    nodePath: process.execPath,
    hub: { origin: "http://hub.test", token: "token" },
    agentDevice: {
      baseUrl: options.daemon ?? "http://127.0.0.1:1234",
      token: "daemon",
      entryPath: "agent-device",
    },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run: (command, args) =>
      Effect.sync(() => {
        commands.push([command, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      }),
    devices: {
      list: Effect.succeed({
        devices: [
          {
            id: "canix-pixel7-api35",
            name: "Pixel 7",
            version: "35",
            platform: "android",
            booted: true,
            physical: false,
          },
        ],
        detail: undefined,
      }),
      screenshot: (target) =>
        Effect.suspend(() => {
          targets.push(target.id);
          return options.capture ?? Effect.succeed(png);
        }),
      boot: () => Effect.die("unexpected boot"),
      shutdown: () => Effect.die("unexpected shutdown"),
      attach: () => Effect.die("unexpected attach"),
    },
  };
  const host = yield* Phone.make(
    { policy, threadProjectRoot: (id) => Effect.sync(() => roots.get(id) ?? policy.projectRoot) },
    ({ signal }) =>
      Effect.gen(function* () {
        connections.push(signal);
        if (options.startup) yield* options.startup;
        return ready;
      }),
  );
  const emulator = (id: string): DeviceHost["Service"] => ({
    id,
    label: id,
    summary: Effect.succeed({
      id,
      label: id,
      kind: id === "local" ? "local" : "ssh",
      platforms: [{ platform: "android", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    current: Effect.succeed(ready),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => Effect.succeed(ready),
    stop: Effect.void,
    stopAgent: Effect.void,
  });
  const hosts = new Map<string, DeviceHost["Service"]>([
    ["local", emulator("local")],
    ["nomad", emulator("nomad")],
    [host.id, host],
  ]);
  const service = yield* DeviceService.makeWithHosts(
    hosts,
    undefined,
    (_, endpoint, key) =>
      Effect.sync(() => {
        configs.set(key!, endpoint.baseUrl);
        return `config-${key}`;
      }),
    undefined,
    {
      bind: ({ session, targetArgs }) =>
        Effect.gen(function* () {
          if (options.bind) yield* options.bind;
          launchers.set(session, targetArgs);
          return `launcher-${session}`;
        }),
      prune: (live) =>
        Effect.sync(() => {
          for (const key of launchers.keys()) if (!live.has(key)) launchers.delete(key);
        }),
    },
  );
  const attach = host.attachTransportSession(policy, session);
  const offer = Effect.gen(function* () {
    yield* host.queue.enqueue({ threadId: owner, deviceId, projectRoot: policy.projectRoot });
    yield* host.queue.promoteNext({
      deviceId,
      sessionExpiresAt: until,
      isThreadEligible: () => Effect.succeed(true),
    });
  });
  const open = service.open(input, context);
  const start = attach.pipe(Effect.andThen(offer), Effect.andThen(open));
  const status = (lifecycleState: AndroidShareLifecycleState) =>
    host.updateShareStatus({ deviceId, lifecycleState, eligibilityBlockers: [] });
  return {
    host,
    service,
    session,
    attach,
    offer,
    open,
    start,
    closed,
    connections,
    roots,
    status,
    targets,
    commands,
    configs,
    launchers,
  };
});

describe("AndroidShareDeviceHost", () => {
  it.effect(
    "publishes schema-valid lifecycle, owner and FIFO state, without changing emulator discovery",
    () =>
      Effect.gen(function* () {
        const { host, service, status, attach, offer, open } = yield* fixture();
        const states: AndroidShareAdvertisedState[] = [];
        yield* host.subscribeAdvertisedStates.pipe(
          Stream.runForEach(([state]) =>
            Effect.sync(() => {
              states.push(state!);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        const before = yield* service.list;
        expect(before.androidShares?.[0]?.lifecycleState).toBe("not_sharing");
        const emulators = before.devices.filter((d) => !d.physical);
        expect(emulators.map((d) => [d.hostId, d.id]).sort()).toEqual([
          ["local", "canix-pixel7-api35"],
          ["nomad", "canix-pixel7-api35"],
        ]);
        expect(before.devices.find((d) => d.hostId === host.id)).toMatchObject({
          id: deviceId,
          platform: "android",
          physical: true,
          booted: false,
        });
        for (const state of [
          "ready",
          "in_use",
          "reserved",
          "released",
          "cleanup_required",
          "interrupted",
        ] as const)
          expect(yield* status(state)).toBeNull();
        expect((yield* status("pairing"))?.lifecycleState).toBe("pairing");
        yield* attach;
        expect(host.view().lifecycleState).toBe("ready");
        expect(yield* status("in_use")).toBeNull();
        expect(yield* Effect.flip(attach)).toMatchObject({ _tag: "DeviceHostError" });
        yield* offer;
        yield* host.queue.enqueue({
          threadId: other,
          deviceId,
          projectRoot: policy.projectRoot,
          reason: "private",
        });
        expect(host.view()).toMatchObject({
          lifecycleState: "reserved",
          owner: { threadId: owner },
          queue: [
            { position: 1, threadId: owner },
            { position: 2, threadId: other },
          ],
        });
        const opened = yield* open;
        const active = yield* service.list;
        const state = active.androidShares![0]!;
        const decoded = decodeState(encodeState(active));
        expect(decodeShare(decoded.hostStatuses[host.id]?.detail)).toEqual(state);
        expect(state).toMatchObject({
          lifecycleState: "in_use",
          owner: { threadId: owner },
          queue: [{ threadId: other, position: 1 }],
        });
        expect(opened.deviceId).toBe(`${deviceId}:${state.reservation!.reservationId}`);
        expect(JSON.stringify(state)).not.toMatch(/10\.20|127\.0|private|project\/allowed|proof/);
        expect(active.devices.filter((d) => !d.physical)).toEqual(emulators);
        yield* service.close({ ...opened, shutdown: true });
        expect(host.view().lifecycleState).toBe("not_sharing");
        expect((yield* host.queue.listQueue(deviceId)).map((e) => e.threadId)).toEqual([other]);
        yield* attach;
        yield* host.detachTransportSession(deviceId, "transport_closed");
        yield* Effect.yieldNow;
        expect([...new Set(states.map((state) => state.lifecycleState))]).toEqual([
          "not_sharing",
          "pairing",
          "ready",
          "reserved",
          "in_use",
          "released",
          "interrupted",
          "cleanup_required",
        ]);
        for (const state of states)
          expect(isAdvertisedState(state), JSON.stringify(state)).toBe(true);
      }).pipe(Effect.provide(deps)),
  );

  it.effect(
    "refuses an unoffered, foreign, wrong-project or simultaneous opener before starting tools",
    () =>
      Effect.gen(function* () {
        const { service, host, attach, offer, open, connections, roots } = yield* fixture();
        expect(yield* Effect.flip(open)).toMatchObject({ _tag: "DeviceHostUnavailableError" });
        yield* attach;
        expect(yield* Effect.flip(open)).toMatchObject({ _tag: "DeviceHostUnavailableError" });
        yield* offer;
        yield* Effect.flip(service.open(input, { workspaceRoot: "/other" }));
        roots.set(owner, "/other");
        yield* Effect.flip(open);
        roots.clear();
        const competing = service.open({ ...input, threadId: other }, context);
        yield* Effect.flip(competing);
        expect(connections).toEqual([]);
        expect((yield* service.state).sessions).toEqual([]);
        const results = yield* Effect.forEach(
          [open, competing, open],
          (operation) => Effect.result(operation),
          { concurrency: 3 },
        );
        expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
        expect(connections).toHaveLength(1);
        expect((yield* service.state).sessions.map((s) => s.threadId)).toEqual([owner]);
        expect((yield* host.queue.getActiveReservation(deviceId))?.threadId).toBe(owner);
      }).pipe(Effect.provide(deps)),
  );

  it.effect("rejects expired offers and sanitizes disabled policy details", () =>
    Effect.gen(function* () {
      const { host, attach, offer, open } = yield* fixture();
      yield* attach;
      yield* offer;
      yield* TestClock.adjust("90 seconds");
      yield* Effect.flip(open);
      expect((yield* host.advertisedState(deviceId))?.lifecycleState).toBe("ready");
      const state = yield* host.updateShareStatus({
        deviceId,
        lifecycleState: "not_sharing",
        eligibilityBlockers: [],
        disabledReason: "failed /etc/private at 10.1.2.3",
      });
      expect(state?.policy).toMatchObject({
        enabled: false,
        disabledReason: "Android sharing is unavailable.",
      });
      expect(isAdvertisedState(state)).toBe(true);
      yield* Effect.flip(attach);
    }).pipe(Effect.provide(deps)),
  );

  it.effect(
    "binds screenshots, settings, diagnostics and launcher to the exact lease, including same-thread reopen",
    () =>
      Effect.gen(function* () {
        const { service, start, launchers, targets, commands, host, configs } = yield* fixture();
        const opened = yield* start;
        const shot = yield* service.screenshot(opened);
        expect(shot.png).toEqual(png);
        yield* Effect.flip(service.screenshot({ ...opened, threadId: other }));
        yield* Effect.flip(
          service.screenshot({ hostId: opened.hostId, deviceId: opened.deviceId }),
        );
        yield* Effect.flip(
          service.action({ ...opened, threadId: other, type: "setAppearance", value: "dark" }),
        );
        expect(commands).toEqual([]);
        yield* Effect.flip(service.screenshot(input));
        expect(targets).toEqual([serial]);
        yield* service.action({ ...opened, type: "setAppearance", value: "dark" });
        expect(commands).toContainEqual([
          "adb",
          "-s",
          serial,
          "shell",
          "cmd",
          "uimode",
          "night",
          "yes",
        ]);
        expect(commands.every((args) => args[2] === serial)).toBe(true);
        const agent = yield* service.agentTarget(opened);
        const targetArgs = [
          "--platform",
          "android",
          "--serial",
          agent.agentDeviceId!,
          ...agent.args,
        ];
        expect(
          yield* service.agentLauncher({
            ...opened,
            targetArgs: [...targetArgs, "--session", "foreign"],
          }),
        ).toEqual(Option.none());
        yield* Effect.flip(service.agentTarget({ ...opened, threadId: other }));
        expect(yield* service.agentLauncher({ ...opened, targetArgs })).toEqual(
          Option.some(`launcher-${agent.session}`),
        );
        expect(launchers.get(agent.session)).toEqual([
          "--platform",
          "android",
          "--serial",
          serial,
          "--config",
          `config-${opened.deviceId}`,
          "--session",
          agent.session,
        ]);
        const port = Number(new URL(configs.get(opened.deviceId)!).port);
        yield* service.close(opened);
        expect(launchers.size).toBe(0);
        const { promise, resolve } = Promise.withResolvers<string>();
        const socket = NodeNet.connect(port, "127.0.0.1");
        socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code!));
        socket.once("connect", () => {
          socket.destroy();
          resolve("connected");
        });
        expect(yield* Effect.promise(() => promise)).toBe("ECONNREFUSED");
        const reopened = yield* start;
        expect(reopened.deviceId).not.toBe(opened.deviceId);
        expect((yield* service.agentTarget(reopened)).session).not.toBe(agent.session);
        yield* Effect.flip(service.screenshot(opened));
        yield* Effect.flip(service.detail(opened));
        yield* Effect.flip(service.action({ ...opened, type: "setAppearance", value: "dark" }));
        yield* Effect.flip(service.agentTarget(opened));
        yield* Effect.flip(host.release(opened));
        expect(yield* service.agentLauncher({ ...reopened, targetArgs })).toEqual(Option.none());
        expect((yield* service.screenshot(reopened)).png).toEqual(png);
      }).pipe(Effect.provide(deps)),
  );

  it.effect.each(["transport_closed", "expired", "eligibility_lost", "server_shutdown"] as const)(
    "interrupts in-flight capture, revokes and requeues on %s without reconnecting",
    (reason) =>
      Effect.gen(function* () {
        const capturing = yield* Deferred.make<void>();
        const { host, service, start, connections, closed } = yield* fixture({
          capture: Deferred.succeed(capturing, undefined).pipe(Effect.andThen(Effect.never)),
        });
        const opened = yield* start;
        const capture = yield* service.screenshot(opened).pipe(Effect.forkChild);
        yield* Deferred.await(capturing);
        if (reason === "expired") yield* TestClock.adjust("600 seconds");
        else if (reason === "server_shutdown") yield* host.stop;
        else if (reason === "eligibility_lost")
          yield* host.updateShareStatus({
            deviceId,
            lifecycleState: "in_use",
            eligibilityBlockers: ["phone_locked"],
          });
        else yield* host.detachTransportSession(deviceId, reason);
        expect(Exit.isFailure(yield* Fiber.await(capture))).toBe(true);
        expect(connections[0]?.aborted).toBe(true);
        expect(closed).toEqual([reason]);
        expect(yield* host.activeSession(deviceId)).toBeNull();
        expect(yield* host.queue.getActiveReservation(deviceId)).toBeNull();
        expect(yield* host.queue.listQueue(deviceId)).toMatchObject([
          { threadId: owner, status: "waiting" },
        ]);
        yield* Effect.flip(service.screenshot(opened));
        yield* Effect.flip(service.agentTarget(opened));
        expect(host.view().lifecycleState).toBe("not_sharing");
        expect((yield* service.list).sessions).toEqual([]);
      }).pipe(Effect.provide(deps)),
  );

  it.effect.each(["startup", "bind"] as const)(
    "cannot publish a late %s after transport loss",
    (phase) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const stalled = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        const { service, start, host, launchers } = yield* fixture({ [phase]: stalled });
        const opening = yield* Effect.gen(function* () {
          const opened = yield* start;
          const agent = yield* service.agentTarget(opened);
          return yield* service.agentLauncher({
            ...opened,
            targetArgs: ["--platform", "android", "--serial", serial, ...agent.args],
          });
        }).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* host.detachTransportSession(deviceId, "transport_closed");
        expect(Exit.isFailure(yield* Fiber.await(opening))).toBe(true);
        expect((yield* service.list).sessions).toEqual([]);
        expect(launchers.size).toBe(0);
      }).pipe(Effect.provide(deps)),
  );

  it.effect("close cancels a claim while helper startup is still pending", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const { service, start, host } = yield* fixture({
        startup: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const pending = yield* start.pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* service.close({ threadId: owner });
      expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true);
      expect(yield* host.queue.getActiveReservation(deviceId)).toBeNull();
      expect((yield* service.list).sessions).toEqual([]);
    }).pipe(Effect.provide(deps)),
  );

  it.effect("honors the queue service's claim and revokes before settlement returns", () =>
    Effect.gen(function* () {
      const { service, host, attach, offer, session, connections } = yield* fixture();
      yield* attach;
      yield* offer;
      const claimed = yield* host.queue.claim({
        deviceId,
        threadId: owner,
        projectRoot: policy.projectRoot,
        sessionExpiresAt: session.expiresAt,
      });
      const opened = yield* service.open({ ...input, deviceId: Phone.handle(claimed) }, context);
      expect(
        yield* host.queue.release({ ...claimed, threadId: other, reason: "released" }),
      ).toBeNull();
      expect(connections[0]?.aborted).toBe(false);
      expect(
        (yield* host.queue.release({ ...claimed, reason: "thread_settled" }))?.revokedAt,
      ).not.toBeNull();
      expect(connections[0]?.aborted).toBe(true);
      yield* Effect.flip(service.screenshot(opened));
      expect(yield* host.queue.listQueue(deviceId)).toEqual([]);
    }).pipe(Effect.provide(deps)),
  );

  it.live("cuts an established launcher connection when the queue revokes the reservation", () =>
    Effect.gen(function* () {
      const daemon = NodeNet.createServer((socket) => socket.pipe(socket));
      yield* Effect.promise(
        () => new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          daemon.close();
        }),
      );
      const address = daemon.address();
      if (!address || typeof address === "string") return yield* Effect.die("Missing TCP address");
      const { host, service, start, configs } = yield* fixture({
        daemon: `http://127.0.0.1:${address.port}`,
      });
      const opened = yield* start;
      yield* service.agentTarget(opened);
      const port = Number(new URL(configs.get(opened.deviceId)!).port);
      const socket = NodeNet.connect(port, "127.0.0.1");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          socket.destroy();
        }),
      );
      const closed = Promise.withResolvers<void>();
      socket.once("close", () => closed.resolve());
      const echo = Promise.withResolvers<string>();
      socket.once("data", (chunk) => echo.resolve(chunk.toString()));
      socket.write("live");
      expect(yield* Effect.promise(() => echo.promise)).toBe("live");
      const result = yield* host.queue.revokeDevice({ deviceId, reason: "user_revoked" });
      yield* Effect.promise(() => closed.promise);
      expect(socket.destroyed).toBe(true);
      expect(result.revokedReservation?.threadId).toBe(owner);
      yield* Effect.flip(service.agentTarget(opened));
    }).pipe(Effect.provide(deps)),
  );

  it.live("routes only a bound panel stream and closes its response on transport loss", () =>
    Effect.gen(function* () {
      const { service, host, start } = yield* fixture();
      const opened = yield* start;
      const requests: string[] = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          return HttpClientResponse.fromWeb(
            request,
            new Response(new ReadableStream({ start: (sink) => sink.enqueue(Uint8Array.of(1)) })),
          );
        }),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        DeviceHubProxy.layer.pipe(
          Layer.provideMerge(Layer.succeed(DeviceService.DeviceService, service)),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
          Layer.provideMerge(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateWebSocketUpgrade: () =>
                Effect.succeed({
                  sessionId: AuthSessionId.make("watcher"),
                  subject: "watcher",
                  method: "bearer-access-token",
                  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                }),
            }),
          ),
          Layer.provideMerge(
            Layer.mock(SessionStore.SessionStore, {
              cookieName: "test",
              legacyCookieName: undefined,
              awaitInvalidation: () => Effect.never,
            }),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const request = (device: string, thread: string) =>
        Effect.promise(() =>
          handler(
            new Request(
              `http://test/api/device-hub/vendor/serve-emu/api/stream-settings?hostId=${host.id}&device=${device}&threadId=${thread}&wsTicket=test`,
            ),
          ),
        );
      expect((yield* request(deviceId, owner)).status).toBe(403);
      expect((yield* request(opened.deviceId, other)).status).toBe(403);
      expect((yield* request(`${opened.deviceId}&reservationId=stale`, owner)).status).toBe(403);
      const response = yield* request(opened.deviceId, owner);
      expect(response.status).toBe(200);
      expect(requests).toEqual([
        `http://hub.test/vendor/serve-emu/api/stream-settings?device=${encodeURIComponent(serial)}`,
      ]);
      const reader = response.body!.getReader();
      expect((yield* Effect.promise(() => reader.read())).value).toEqual(Uint8Array.of(1));
      yield* host.detachTransportSession(deviceId, "transport_closed");
      expect((yield* Effect.promise(() => reader.read())).done).toBe(true);
      expect((yield* request(opened.deviceId, owner)).status).toBe(403);
    }).pipe(Effect.provide(deps)),
  );
});
