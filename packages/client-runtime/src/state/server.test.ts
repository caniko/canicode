import {
  AuthOrchestrationReadScope,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettingsSyncSnapshot,
  EnvironmentId,
  ServerSelfUpdateError,
  ProviderInstanceId,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  type ServerLifecycleWelcomePayload,
  type ServerSelfUpdateOutcome,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { RpcClientError } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createServerEnvironmentAtoms,
  diffSyncedClientSettings,
  PendingClientSettingsWrites,
  pickSyncedClientPatch,
  reconcileClientSettings,
  type FetchedMachineCatalog,
  makeEnvironmentServerWelcomeState,
  makeEnvironmentServerConfigState,
  isLegacyUpdateHandoffLoss,
  pruneInvalidatedWorkspaceSnapshots,
  recordFetchedWorkspaceSnapshot,
  withFetchedWorkspaceSnapshots,
  matchesServerUpdateReadyEvent,
  nudgeReconnectDuringUpdateRestart,
  resolveServerConfigValue,
  resolveServerWelcomeState,
  resolveServerUpdateProgressResult,
  serverUpdateStateAtom,
  serverUpdateFailureText,
  validateServerUpdateReadyEvent,
  waitForDesktopUpdateTarget,
} from "./server.ts";
import { errorDisplayMessage, errorI18nMessage } from "../errors/translatable.ts";
import { runAtomCommand } from "./runtime.ts";

describe("client settings sync", () => {
  const server = {
    seeded: true,
    settings: { ...DEFAULT_CLIENT_SETTINGS, fullTranscript: true, fontSizeInterface: 19 },
  } satisfies ClientSettingsSyncSnapshot & { settings: typeof DEFAULT_CLIENT_SETTINGS };

  it("neither seeds defaults or device-local preferences nor applies an unseeded snapshot", () => {
    const local = { ...DEFAULT_CLIENT_SETTINGS, fontSizeInterface: 15 };
    const unseeded = { ...server, seeded: false };
    expect(reconcileClientSettings({ local, server: unseeded, pending: {} })).toEqual({
      kind: "none",
    });
    expect(
      reconcileClientSettings({
        local: { ...local, fullTranscript: !DEFAULT_CLIENT_SETTINGS.fullTranscript },
        server: unseeded,
        pending: {},
      }),
    ).toEqual({ kind: "seed", patch: { fullTranscript: !DEFAULT_CLIENT_SETTINGS.fullTranscript } });
  });

  it("protects device-local settings in both directions and keeps pending writes over remote echoes", () => {
    const local = { ...DEFAULT_CLIENT_SETTINGS, fullTranscript: false, fontSizeInterface: 15 };
    expect(pickSyncedClientPatch({ fullTranscript: false, fontSizeInterface: 15 })).toEqual({
      fullTranscript: false,
    });
    expect(diffSyncedClientSettings(local, { ...local, fontSizeInterface: 17 })).toEqual({});

    const pending = new PendingClientSettingsWrites();
    pending.begin({ fullTranscript: true });
    pending.begin({ fullTranscript: false });
    pending.settle({ fullTranscript: true });
    expect(reconcileClientSettings({ local, server, pending: pending.snapshot() })).toEqual({
      kind: "none",
    });
    pending.settle({ fullTranscript: false });
    expect(reconcileClientSettings({ local, server, pending: pending.snapshot() })).toEqual({
      kind: "apply",
      settings: { ...local, fullTranscript: true },
    });
  });
});

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
  environment: { capabilities: { environmentThemes: true } },
} as unknown as ServerConfig;

const snapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.succeed(CONFIG),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

describe("update restart reconnect nudges", () => {
  it.effect("retries a desktop commit that was lost before delivery", () =>
    Effect.gen(function* () {
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const ready = (serverVersion: string) =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-09-01T00:00:00.000Z",
            environment: { serverVersion },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      yield* Queue.offerAll(readyEvents, [ready("0.0.30"), ready("0.0.31")]);
      const retries = yield* Ref.make(0);
      const disconnect = new RpcClientError.RpcClientError({
        reason: new Socket.SocketCloseError({ code: 1006 }),
      });

      const result = yield* waitForDesktopUpdateTarget(
        "0.0.31",
        Queue.take(readyEvents),
        Ref.update(retries, (count) => count + 1).pipe(Effect.andThen(Effect.fail(disconnect))),
      );

      expect(result.payload.environment.serverVersion).toBe("0.0.31");
      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );

  it.effect("retries rejected credentials only while the update restart is in progress", () =>
    Effect.gen(function* () {
      const retries = yield* Ref.make(0);

      yield* nudgeReconnectDuringUpdateRestart({
        stateChanges: Stream.fromIterable([
          { phase: "blocked", lastFailure: { reason: "permission" } },
          {
            phase: "blocked",
            lastFailure: {
              reason: "authentication",
              detail: "The environment credential is invalid.",
            },
          },
          { phase: "blocked", lastFailure: { reason: "configuration" } },
        ]),
        retryNow: Ref.update(retries, (count) => count + 1),
        interval: Duration.zero,
      });

      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );
});

describe("accepted server update recovery", () => {
  it.effect.each([
    { loss: "interrupt", resumes: true },
    { loss: "socket", resumes: true },
    { loss: "server_error", resumes: false },
    { loss: "track_mismatch", method: "desktop-managed", resumes: false },
    { loss: "track_mismatch", method: "desktop-managed", unary: true, resumes: false },
    { loss: "no_progress", resumes: false },
    { loss: "cancel", resumes: false },
    { loss: "socket", method: "respawn", resumes: true },
    { loss: "socket", method: "desktop-managed", resumes: false },
  ] as const)("handles $loss with $method, unary=$unary and recovery=$resumes", (scenario) =>
    Effect.gen(function* () {
      const { loss, resumes } = scenario;
      const method = "method" in scenario ? scenario.method : "boot-service";
      const trackMismatch = new ServerSelfUpdateError({
        reason:
          "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
        trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
      });
      const observing = yield* Deferred.make<void>();
      const cancelFiber = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const oldReadyObserved = yield* Deferred.make<void>();
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const config = {
        ...CONFIG,
        environment: {
          ...CONFIG.environment,
          serverVersion: "0.0.30",
          capabilities: {
            serverSelfUpdate: method,
            serverSelfUpdateProgress: !("unary" in scenario),
          },
        },
      } as ServerConfig;
      const ready = (serverVersion: string) =>
        ({
          version: 1,
          sequence: 1,
          type: "ready",
          payload: { at: "2026-09-01T00:00:00.000Z", environment: { serverVersion } },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      let requested = false;
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        // Before the request, a boot-service update reads the accepting server's ready.
        [WS_METHODS.subscribeServerLifecycle]: () =>
          requested
            ? Stream.fromEffect(Deferred.succeed(observing, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.fromQueue(readyEvents)),
                Stream.tap((event) =>
                  event.payload.environment.serverVersion === "0.0.30"
                    ? Deferred.succeed(oldReadyObserved, undefined)
                    : Effect.void,
                ),
              )
            : Stream.make(ready("0.0.30")).pipe(Stream.concat(Stream.never)),
        [WS_METHODS.serverUpdateServer]: () => Effect.fail(trackMismatch),
        [WS_METHODS.serverUpdateServerWithProgress]: () =>
          Stream.unwrap(
            Effect.sync(() => {
              requested = true;
              return loss === "no_progress"
                ? Stream.empty
                : Stream.make({ type: "progress" as const, stage: "downloading" as const });
            }),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(
                loss === "cancel"
                  ? Effect.fiber.pipe(
                      Effect.flatMap((fiber) => Deferred.succeed(cancelFiber, fiber)),
                      Effect.andThen(Effect.never),
                    )
                  : loss === "interrupt"
                    ? Effect.interrupt
                    : Effect.fail(
                        loss === "server_error"
                          ? new ServerSelfUpdateError({
                              reason: "Archive verification failed.",
                            })
                          : loss === "track_mismatch"
                            ? trackMismatch
                            : new RpcClientError.RpcClientError({
                                reason: new Socket.SocketCloseError({ code: 1006 }),
                              }),
                      ),
              ),
            ),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
        _id,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        runStream,
        followStream: runStream,
        stateChanges: () => Stream.never,
        retryNow: () => Effect.void,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
          Layer.succeed(Persistence.EnvironmentCacheStore, {
            loadServerConfig: () => Effect.succeedNone,
          } as unknown as Persistence.EnvironmentCacheStore["Service"]),
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(config),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      const pending = runAtomCommand(
        registry,
        atoms.updateServer,
        { environmentId: TARGET.environmentId, input: { targetVersion: "0.0.31" } },
        { reportFailure: false, reportDefect: false },
      );
      if (loss === "cancel") {
        yield* Fiber.interrupt(yield* Deferred.await(cancelFiber));
        const cancelled = yield* Effect.promise(() => pending);
        expect(cancelled._tag).toBe("Failure");
        if (cancelled._tag === "Failure")
          expect(Cause.hasInterruptsOnly(cancelled.cause)).toBe(true);
        expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({
          status: "idle",
        });
        expect(yield* Deferred.isDone(observing)).toBe(false);
        return;
      }
      const first = yield* Effect.raceFirst(
        Effect.promise(() => pending).pipe(Effect.as("settled")),
        Deferred.await(observing).pipe(Effect.as("observing")),
      );
      if (!resumes) {
        expect(first).toBe("settled");
        const failure = yield* Effect.promise(() => pending);
        expect(AsyncResult.isFailure(failure)).toBe(true);
        const failed = registry.get(serverUpdateStateAtom(TARGET.environmentId));
        expect(failed).toMatchObject({ status: "failed" });
        if (
          loss === "track_mismatch" &&
          AsyncResult.isFailure(failure) &&
          failed.status === "failed"
        ) {
          const cause = Cause.squash(failure.cause);
          const marked = errorI18nMessage(cause);
          expect(marked).toHaveLength(2);
          expect(failed.i18nMessage).toEqual(marked);
          expect(errorDisplayMessage(cause)).toBe(trackMismatch.message);
          expect(serverUpdateFailureText(failed)).toBe(trackMismatch.message);
        }
        return;
      }
      expect(first).toBe("observing");
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toMatchObject({
        status: "running",
        stage: "resuming",
      });
      yield* Queue.offer(readyEvents, ready("0.0.30"));
      yield* Deferred.await(oldReadyObserved);
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toMatchObject({
        status: "running",
      });
      yield* Queue.offer(readyEvents, ready("0.0.31"));
      expect(AsyncResult.isSuccess(yield* Effect.promise(() => pending))).toBe(true);
      expect(registry.get(serverUpdateStateAtom(TARGET.environmentId))).toEqual({
        status: "idle",
      });
    }),
  );
});

it("keeps a running server update after the screen showing it closes", () => {
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  const stateAtom = serverUpdateStateAtom(TARGET.environmentId);
  const running = {
    status: "running",
    stage: "downloading",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
  } as const;
  const unmount = registry.mount(stateAtom);
  registry.set(stateAtom, running);
  unmount();

  expect(registry.get(stateAtom)).toEqual(running);
  registry.dispose();
});

const makeConfigPersistenceHarness = Effect.fn("test.makeConfigPersistenceHarness")(function* (
  saveServerConfig: Persistence.EnvironmentCacheStore["Service"]["saveServerConfig"],
  machineCatalogs?: Stream.Stream<ReadonlyArray<FetchedMachineCatalog>>,
) {
  const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
  const client = {
    [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
  } as unknown as WsRpcProtocolClient;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () =>
      Effect.succeedSome({ ...CONFIG, keybindingsConfigPath: "/cached/keybindings.json" }),
    saveServerConfig,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const state = yield* makeEnvironmentServerConfigState(
    { environmentThemes: true, usageLimitSources: true },
    machineCatalogs,
  ).pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
  );
  const send = Effect.fn("test.sendConfigEvent")(function* (event: ServerConfigStreamEvent) {
    yield* Queue.offer(events, event);
    return yield* SubscriptionRef.changes(state).pipe(
      Stream.filter(Option.isSome),
      Stream.map((value) => value.value),
      Stream.filter((projection) => projection.latestEvent === event),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });
  return { send, state };
});

describe("server state projection", () => {
  it.effect("caches the lists a cwd snapshot loaded for a catalog digest", () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<ReadonlyArray<ServerConfig>>([]);
      const catalogs = yield* Queue.unbounded<ReadonlyArray<FetchedMachineCatalog>>();
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const otherInstanceId = ProviderInstanceId.make("codex");
      const thirdInstanceId = ProviderInstanceId.make("cursor");
      const slashCommands = [{ name: "compact" }];
      // What the server sends: a digest in place of the two lists.
      const snapshot = (catalogDigest = "d1") =>
        snapshotEvent({
          ...CONFIG,
          providers: [
            { instanceId, slashCommands: [], skills: [], catalogDigest },
            { instanceId: otherInstanceId, slashCommands: [], skills: [], catalogDigest: "c1" },
            { instanceId: thirdInstanceId, slashCommands: [], skills: [], catalogDigest: "t1" },
          ],
        } as unknown as ServerConfig);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeConfigPersistenceHarness(
            (_id, config) => Ref.update(saved, (values) => [...values, config]),
            Stream.fromQueue(catalogs),
          );
          yield* h.send(snapshot());
          yield* Queue.offer(catalogs, [{ instanceId, digest: "d1", slashCommands, skills: [] }]);
          const loaded = yield* SubscriptionRef.changes(h.state).pipe(
            Stream.map((value) => Option.getOrThrow(value).config.providers[0]),
            Stream.filter((provider) => provider?.loadedCatalogDigest === "d1"),
            Stream.runHead,
          );
          expect(Option.getOrThrow(loaded)?.slashCommands).toEqual(slashCommands);

          yield* TestClock.adjust("10 seconds");
          expect((yield* Ref.get(saved)).at(-1)?.providers[0]).toMatchObject({
            slashCommands,
            loadedCatalogDigest: "d1",
          });

          // A reconnect sends the digest again, and the loaded lists stay.
          const reconnected = yield* h.send(snapshot());
          expect(reconnected.config.providers[0]).toMatchObject({
            slashCommands,
            loadedCatalogDigest: "d1",
          });

          // A reply for an older catalog that lands late does not replace the current lists.
          const late = { instanceId, digest: "d0", slashCommands: [{ name: "old" }], skills: [] };
          yield* Queue.offer(catalogs, [late]);
          yield* Queue.offer(catalogs, [
            late,
            { instanceId: otherInstanceId, digest: "c1", slashCommands: [], skills: [] },
          ]);
          const settled = yield* SubscriptionRef.changes(h.state).pipe(
            Stream.map((value) => Option.getOrThrow(value).config.providers),
            Stream.filter((providers) => providers[1]?.loadedCatalogDigest === "c1"),
            Stream.runHead,
          );
          expect(Option.getOrThrow(settled)[0]).toMatchObject({
            slashCommands,
            loadedCatalogDigest: "d1",
          });

          // A reply for a newer catalog can land before the config names its digest. It is
          // kept, and applies when the config does.
          const newer = { instanceId, digest: "d2", slashCommands: [{ name: "new" }], skills: [] };
          yield* Queue.offer(catalogs, [
            newer,
            { instanceId: thirdInstanceId, digest: "t1", slashCommands: [], skills: [] },
          ]);
          const kept = yield* SubscriptionRef.changes(h.state).pipe(
            Stream.map((value) => Option.getOrThrow(value).config.providers),
            Stream.filter((providers) => providers[2]?.loadedCatalogDigest === "t1"),
            Stream.runHead,
          );
          expect(Option.getOrThrow(kept)[0]).toMatchObject({ loadedCatalogDigest: "d1" });
          const advanced = yield* h.send(snapshot("d2"));
          expect(advanced.config.providers[0]).toMatchObject({
            slashCommands: newer.slashCommands,
            loadedCatalogDigest: "d2",
          });
        }),
      );
    }),
  );

  it("only treats a legacy transport interruption as an unacknowledged handoff", () => {
    expect(isLegacyUpdateHandoffLoss(Cause.interrupt(1))).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketCloseError({ code: 1006 }),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketOpenError({
              kind: "Unknown",
              cause: new Error("connection refused"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "incompatible protocol",
              cause: new Error("invalid response"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(isLegacyUpdateHandoffLoss(Cause.fail(new Error("Install failed.")))).toBe(false);
  });

  it.effect("resumes after the progress stream disconnects following completion", () => {
    const result = {
      targetVersion: "0.0.31",
      method: "respawn" as const,
    };
    const disconnect = new RpcClientError.RpcClientError({
      reason: new Socket.SocketCloseError({ code: 1006 }),
    });

    return Effect.gen(function* () {
      const resumed = yield* resolveServerUpdateProgressResult(
        result.targetVersion,
        Option.some(result),
        Exit.fail(disconnect),
      );
      expect(resumed).toEqual(result);
    });
  });

  it.effect("correlates launcher outcomes and fails immediately after rollback", () =>
    Effect.gen(function* () {
      const result = {
        targetVersion: "0.0.31",
        method: "boot-service" as const,
        updateId: "update-1",
      };
      const ready = (status: "committed" | "rolled-back") =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-08-01T00:00:00.000Z",
            environment: { serverVersion: status === "committed" ? "0.0.31" : "0.0.30" },
            updateOutcome: {
              id: "update-1",
              fromVersion: "0.0.30",
              targetVersion: "0.0.31",
              status,
              ...(status === "rolled-back" ? { reason: "prepared-timeout" } : {}),
            },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];

      expect(matchesServerUpdateReadyEvent(result, ready("committed"))).toBe(true);
      yield* validateServerUpdateReadyEvent(result, ready("committed"));
      const rollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, ready("rolled-back")),
      );
      expect(rollback.message).toBe("prepared-timeout");
      const foreign = ready("rolled-back");
      const foreignRollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, {
          ...foreign,
          payload: {
            ...foreign.payload,
            updateOutcome: { ...foreign.payload.updateOutcome!, id: "manual-1" },
          },
        }),
      );
      expect(foreignRollback).toMatchObject({
        status: "failed",
        reason: "The service launcher resumed without committing the requested server version.",
      });
    }),
  );

  it.effect("clears a welcome until the reconnected session sends its own", () =>
    Effect.gen(function* () {
      const firstEvents = yield* Queue.unbounded<{
        readonly type: "welcome" | "ready";
        readonly payload: unknown;
      }>();
      const secondEvents = yield* Queue.unbounded<{
        readonly type: "welcome" | "ready";
        readonly payload: unknown;
      }>();
      const firstClient = {
        [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(firstEvents),
      } as unknown as WsRpcProtocolClient;
      const secondClient = {
        [WS_METHODS.subscribeServerLifecycle]: () => Stream.fromQueue(secondEvents),
      } as unknown as WsRpcProtocolClient;
      const firstSession = session(firstClient);
      const secondSession = session(secondClient);
      const supervisorSession = yield* SubscriptionRef.make(Option.some(firstSession));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: supervisorSession,
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const firstWelcome = {
        environment: {} as ServerLifecycleWelcomePayload["environment"],
        cwd: "/first",
        projectName: "first",
      } as ServerLifecycleWelcomePayload;
      const secondWelcome = {
        environment: {} as ServerLifecycleWelcomePayload["environment"],
        cwd: "/second",
        projectName: "second",
      } as ServerLifecycleWelcomePayload;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* makeEnvironmentServerWelcomeState().pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          );
          const nextResolved = (
            predicate: (value: ServerLifecycleWelcomePayload | null) => boolean,
          ) =>
            SubscriptionRef.changes(state).pipe(
              Stream.map(resolveServerWelcomeState),
              Stream.filter(predicate),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );

          const first = yield* nextResolved((value) => value === firstWelcome).pipe(
            Effect.forkChild,
          );
          yield* Queue.offer(firstEvents, { type: "welcome", payload: firstWelcome });
          expect(yield* Fiber.join(first)).toBe(firstWelcome);

          const cleared = yield* nextResolved((value) => value === null).pipe(Effect.forkChild);
          yield* SubscriptionRef.set(supervisorSession, Option.some(secondSession));
          expect(yield* Fiber.join(cleared)).toBeNull();
          expect(resolveServerWelcomeState(yield* SubscriptionRef.get(state))).toBeNull();

          const second = yield* nextResolved((value) => value === secondWelcome).pipe(
            Effect.forkChild,
          );
          yield* Queue.offer(secondEvents, { type: "welcome", payload: secondWelcome });
          expect(yield* Fiber.join(second)).toBe(secondWelcome);
        }),
      );
    }),
  );

  it("prefers an active session config over cache until a live event arrives", () => {
    const config = (source: string, serverVersion: string) =>
      ({
        ...CONFIG,
        environment: { serverVersion },
        settings: { source },
      }) as unknown as ServerConfig;
    const cached = config("cache", "0.0.29");
    const staleLive = config("stale-live", "0.0.29");
    const initial = config("session", "0.0.30");
    const live = config("live", "0.0.30");

    expect(
      resolveServerConfigValue(
        {
          config: cached,
          latestEvent: snapshotEvent(cached),
          source: "cache",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: staleLive,
          latestEvent: snapshotEvent(staleLive),
          source: "live",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: live,
          latestEvent: snapshotEvent(live),
          source: "live",
        },
        initial,
      ),
    ).toBe(live);
  });

  it("merges fetched workspace snapshots only from servers that omit them", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const snapshot = (cwd: string, command: string) => ({
      cwd,
      checkedAt: "2026-10-25T00:00:00.000Z",
      slashCommands: [{ name: command }],
      skills: [],
    });
    const provider = (
      instanceId: ProviderInstanceId,
      workspaceSnapshots?: ReadonlyArray<ReturnType<typeof snapshot>>,
      slashCommands: ReadonlyArray<{ readonly name: string }> = [],
    ) =>
      ({
        instanceId,
        enabled: true,
        slashCommands,
        skills: [],
        ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
      }) as unknown as ServerConfig["providers"][number];
    const configWith = (onDemand: boolean, providers: ServerConfig["providers"]) =>
      ({
        ...CONFIG,
        environment: { capabilities: { providerWorkspaceSnapshotsOnDemand: onDemand } },
        providers,
      }) as unknown as ServerConfig;
    const claudeA = snapshot("/a", "claude");
    const record = (
      current: Parameters<typeof recordFetchedWorkspaceSnapshot>[0],
      instanceId: ProviderInstanceId,
      fresh: boolean,
      reply: ServerConfig["providers"],
    ) =>
      recordFetchedWorkspaceSnapshot(
        current,
        { instanceId, cwd: "/a", fresh },
        reply,
        provider(instanceId),
      );

    let fetched = record([], claude, false, [provider(claude, [claudeA])]);
    fetched = record(fetched, codex, false, [provider(codex, [snapshot("/a", "codex")])]);
    const merged = withFetchedWorkspaceSnapshots(
      configWith(true, [provider(claude), provider(codex)]),
      fetched,
    );
    expect(merged.providers[0]?.workspaceSnapshots).toEqual([claudeA]);
    // An unchanged answer keeps the cache, so config readers do not re-render.
    expect(
      record(fetched, claude, false, [
        provider(claude, [JSON.parse(JSON.stringify(claudeA)) as typeof claudeA]),
      ]),
    ).toBe(fetched);

    // Health checks and usage updates leave the snapshot in place.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), checkedAt: "2026-10-25T00:09:00.000Z", usageLimits: {} },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toEqual([claudeA]);

    // New provider-wide commands, such as a live session's, retire the old snapshot.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [provider(claude, undefined, [{ name: "live" }])]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A server rescan that changed the skills retires the snapshot fetched before it.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), workspaceRescannedAt: "2026-10-25T00:09:00.000Z" },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A catalog digest stands for the lists: loading them keeps the snapshot, a new digest retires it.
    const digested = (catalogDigest: string, slashCommands: ReadonlyArray<{ name: string }> = []) =>
      ({ ...provider(claude, undefined, slashCommands), catalogDigest }) as ReturnType<
        typeof provider
      >;
    const fetchedByDigest = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [provider(claude, [claudeA])],
      digested("d1"),
    );
    const snapshotsFor = (current: ReturnType<typeof provider>) =>
      withFetchedWorkspaceSnapshots(configWith(true, [current]), fetchedByDigest).providers[0]
        ?.workspaceSnapshots;
    expect(snapshotsFor(digested("d1", [{ name: "loaded" }]))).toEqual([claudeA]);
    expect(snapshotsFor(digested("d2"))).toBeUndefined();

    // Older servers send every snapshot and every drop; their config stands.
    const legacy = configWith(false, [provider(claude)]);
    expect(withFetchedWorkspaceSnapshots(legacy, fetched)).toBe(legacy);

    // An account, org, or endpoint switch with an unchanged machine catalog drops already-fetched
    // workspace snapshots (including workspace models), whereas a same-account label update keeps them.
    const withAuth = (
      auth: NonNullable<ServerConfig["providers"][number]["auth"]>,
      workspaceSnapshots?: ReadonlyArray<
        ReturnType<typeof snapshot> & { models?: ReadonlyArray<unknown> }
      >,
    ) =>
      ({
        ...provider(claude, workspaceSnapshots),
        catalogDigest: "d-auth",
        models: [
          { slug: "claude-sonnet-4-6", name: "Sonnet", isCustom: false, capabilities: null },
        ],
        auth,
      }) as unknown as ServerConfig["providers"][number];
    const workspaceWithModels = {
      ...claudeA,
      models: [{ slug: "claude-opus-4-6", name: "Opus", isCustom: false, capabilities: null }],
    };
    const authAccountA = {
      status: "authenticated" as const,
      type: "oauth",
      label: "Claude Max",
      email: "alice@example.com",
      workspaceId: "org-1",
      endpoint: "https://api.a.example",
    };
    const fetchedWithAuth = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [withAuth(authAccountA, [workspaceWithModels])],
      withAuth(authAccountA),
    );
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [withAuth({ ...authAccountA, label: "Claude Pro" })]),
        fetchedWithAuth,
      ).providers[0]?.workspaceSnapshots,
    ).toEqual([workspaceWithModels]);
    for (const switchedAuth of [
      { ...authAccountA, email: "bob@example.com" },
      { ...authAccountA, workspaceId: "org-2" },
      { ...authAccountA, endpoint: "https://api.b.example" },
      { ...authAccountA, type: "api-key" },
      { status: "unauthenticated" as const },
    ]) {
      const switchedConfig = configWith(true, [withAuth(switchedAuth)]);
      expect(
        withFetchedWorkspaceSnapshots(switchedConfig, fetchedWithAuth).providers[0]
          ?.workspaceSnapshots,
      ).toBeUndefined();
      // R35 #7: Pruning on B permanently discards A's snapshot so A -> B -> A cannot resurrect it.
      const prunedOnB = pruneInvalidatedWorkspaceSnapshots(fetchedWithAuth, switchedConfig);
      expect(prunedOnB).toEqual([]);
      expect(
        withFetchedWorkspaceSnapshots(configWith(true, [withAuth(authAccountA)]), prunedOnB)
          .providers[0]?.workspaceSnapshots,
      ).toBeUndefined();
    }

    // R48: A fresh scan reply drops only the scanned provider's own snapshot; cross-provider
    // invalidation is driven by the server's pre-scan config push so a concurrent post-invalidation
    // snapshot for another provider is preserved.
    const afterFreshEmpty = record(fetched, claude, true, []);
    expect(afterFreshEmpty.map((entry) => entry.instanceId)).toEqual([codex]);
    expect(
      pruneInvalidatedWorkspaceSnapshots(
        afterFreshEmpty,
        configWith(true, [
          provider(claude),
          {
            ...provider(codex),
            workspaceRescannedAt: "2026-10-25T00:10:00.000Z",
          } as ReturnType<typeof provider>,
        ]),
      ),
    ).toEqual([]);
  });

  it.effect.each([true, false])(
    "starts from cached configuration and writes only a changed live projection (changed: %s)",
    (changed) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
        const client = {
          [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const savedConfigs = yield* Queue.unbounded<ServerConfig>();
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedSome(CONFIG),
          saveServerConfig: (_environmentId, config) => Queue.offer(savedConfigs, config),
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const state = yield* makeEnvironmentServerConfigState({}).pipe(
              Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
              Effect.provideService(Persistence.EnvironmentCacheStore, cache),
            );
            expect(Option.getOrThrow(yield* SubscriptionRef.get(state)).config).toBe(CONFIG);

            const live = changed
              ? { ...CONFIG, keybindingsConfigPath: "/live/keybindings.json" }
              : CONFIG;
            yield* Queue.offer(events, snapshotEvent(live));
            const projected = yield* SubscriptionRef.changes(state).pipe(
              Stream.filter((value) =>
                Option.match(value, {
                  onNone: () => false,
                  onSome: (projection) => projection.source === "live",
                }),
              ),
              Stream.runHead,
            );
            expect(Option.getOrThrow(Option.getOrThrow(projected)).config).toEqual(live);
          }),
        );

        const saved = yield* Queue.poll(savedConfigs);
        if (changed) {
          expect(Option.getOrThrow(saved).keybindingsConfigPath).toBe("/live/keybindings.json");
        } else {
          expect(Option.isNone(saved)).toBe(true);
        }
      }),
  );
});

describe("launcher update resume", () => {
  const UPDATE_CONFIG = {
    ...CONFIG,
    environment: {
      serverVersion: "0.0.30",
      capabilities: { serverSelfUpdate: "boot-service", serverSelfUpdateProgress: true },
    },
  } as unknown as ServerConfig;

  const ready = (at: string, serverVersion: string, updateOutcome?: ServerSelfUpdateOutcome) =>
    ({
      version: 1,
      sequence: 1,
      type: "ready",
      payload: { at, environment: { serverVersion }, ...(updateOutcome ? { updateOutcome } : {}) },
    }) as ServerLifecycleStreamEvent;
  const after = (delay: Duration.Input, event: ServerLifecycleStreamEvent) =>
    Stream.fromEffect(Effect.as(Effect.sleep(delay), event));
  const committed = (id: string, fromVersion: string, targetVersion: string) => ({
    id,
    fromVersion,
    targetVersion,
    status: "committed" as const,
  });
  const ACCEPTING = ready("2026-08-01T00:00:00.000Z", "0.0.30");
  const REPLACEMENT = ready("2026-08-01T00:05:00.000Z", "0.0.31");

  // Lifecycle subscriptions opened before the update is acknowledged reach the accepting
  // process; later ones reach whatever the host has become.
  const launchUpdate = Effect.fn("ServerUpdateTest.launchUpdate")(function* (host: {
    readonly accepting: Stream.Stream<ServerLifecycleStreamEvent>;
    readonly resumed: Stream.Stream<ServerLifecycleStreamEvent>;
    readonly reconnectAfterBaseline?: boolean;
  }) {
    const started = yield* Deferred.make<void>();
    const resumeSubscribed = yield* Deferred.make<void>();
    let acknowledged = false;
    const client = {
      [WS_METHODS.subscribeServerConfig]: () => Stream.never,
      [WS_METHODS.serverUpdateServerWithProgress]: () =>
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(
              Effect.sync(() => {
                acknowledged = true;
                return {
                  type: "complete" as const,
                  result: {
                    targetVersion: "0.0.31",
                    method: "boot-service" as const,
                    updateId: "update-1",
                  },
                };
              }),
            ),
          ),
        ),
      [WS_METHODS.subscribeServerLifecycle]: () => {
        const events = acknowledged
          ? Deferred.succeed(resumeSubscribed, undefined).pipe(Effect.as(host.resumed))
          : Effect.succeed(host.accepting);
        const reconnect =
          !acknowledged && host.reconnectAfterBaseline === true
            ? SubscriptionRef.set(supervisor.session, Option.some(updateSession()))
            : Effect.void;
        return Stream.unwrap(
          Deferred.succeed(started, undefined).pipe(Effect.andThen(events)),
        ).pipe(Stream.concat(Stream.never), Stream.ensuring(reconnect));
      },
    } as unknown as WsRpcProtocolClient;
    const updateSession = (): RpcSession => ({
      ...session(client),
      initialConfig: Effect.succeed(UPDATE_CONFIG),
    });
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      session: yield* SubscriptionRef.make(Option.some(updateSession())),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
    const run: Environments["run"] = (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const runStream: Environments["runStream"] = (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const environments = EnvironmentRegistry.EnvironmentRegistry.of({
      run,
      runStream,
      followStream: runStream,
      stateChanges: () => Stream.never,
      retryNow: () => Effect.void,
    } as unknown as Environments);
    const cache = Persistence.EnvironmentCacheStore.of({
      loadShell: () => Effect.succeedNone,
      saveShell: () => Effect.void,
      loadThread: () => Effect.succeedNone,
      saveThread: () => Effect.void,
      removeThread: () => Effect.void,
      loadServerConfig: () => Effect.succeedNone,
      saveServerConfig: () => Effect.void,
      loadVcsRefs: () => Effect.succeedNone,
      saveVcsRefs: () => Effect.void,
      removeVcsRefs: () => Effect.void,
      clearVcsRefs: () => Effect.void,
      clear: () => Effect.void,
    });
    // Share the test clock so the command's timers and the host's restart run on TestClock.
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
        Layer.succeed(Persistence.EnvironmentCacheStore, cache),
        Layer.succeed(Clock.Clock, yield* Clock.Clock),
        Layer.succeed(Scheduler.Scheduler, yield* Scheduler.Scheduler),
      ),
    );
    const initialConfigValueAtom = Atom.make(UPDATE_CONFIG);
    const atoms = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => initialConfigValueAtom,
    });
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const updateStateAtom = serverUpdateStateAtom(TARGET.environmentId);

    yield* Effect.promise((signal) =>
      runAtomCommand(
        registry,
        atoms.updateServer,
        { environmentId: TARGET.environmentId, input: { targetVersion: "0.0.31" } },
        { reportFailure: false, reportDefect: false, signal },
      ),
    ).pipe(Effect.forkScoped);
    return {
      // The host saw its first call: the update request or a lifecycle subscription.
      started: Deferred.await(started),
      resumeSubscribed: Deferred.await(resumeSubscribed),
      state: () => registry.get(updateStateAtom),
    };
  });

  const UNCOMMITTED_RESUME = {
    status: "failed",
    stage: "resuming",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
    message: "The service launcher resumed without committing the requested server version.",
  };

  it.effect("fails promptly when a server the launcher did not start comes back", () =>
    Effect.gen(function* () {
      const update = yield* launchUpdate({
        accepting: Stream.make(ACCEPTING),
        resumed: after("1 second", ACCEPTING).pipe(Stream.concat(after("1 minute", REPLACEMENT))),
      });
      yield* update.resumeSubscribed;

      yield* TestClock.adjust("1 second");
      expect(update.state()).toMatchObject({ status: "running", stage: "resuming" });
      yield* TestClock.adjust("1 minute");
      expect(update.state()).toEqual(UNCOMMITTED_RESUME);
    }),
  );

  it.effect(
    "waits for this update's outcome when a reconnect lands between the baseline and the request",
    () =>
      Effect.gen(function* () {
        const update = yield* launchUpdate({
          reconnectAfterBaseline: true,
          accepting: Stream.make(ACCEPTING),
          // The process that accepted the update over the new session replays its own ready first.
          resumed: after("1 second", ready("2026-08-01T00:01:00.000Z", "0.0.30")).pipe(
            Stream.concat(
              after(
                "1 minute",
                ready(
                  "2026-08-01T00:05:00.000Z",
                  "0.0.31",
                  committed("update-1", "0.0.30", "0.0.31"),
                ),
              ),
            ),
          ),
        });
        yield* update.resumeSubscribed;

        yield* TestClock.adjust("1 second");
        expect(update.state()).toMatchObject({ status: "running", stage: "resuming" });
        yield* TestClock.adjust("1 minute");
        expect(update.state()).toMatchObject({ status: "idle" });
      }),
  );

  it.live(
    "preserves a refreshProviders workspace snapshot in both reply/push arrival orders while rejecting superseding updates",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
          type ServerProviderEntry = ServerConfig["providers"][number];
          const claudeId = ProviderInstanceId.make("claude");
          const cwd = "/repo/r47-order";
          const makeProvider = (
            workspaceRescannedAt: string,
            workspaceSnapshots?: ServerProviderEntry["workspaceSnapshots"],
            sparseReply = false,
            options?: {
              readonly modelSlug?: string;
              readonly email?: string;
              readonly workspaceBasisDigest?: string;
              readonly workspaceBasisEpoch?: string;
              readonly workspaceBasisRevision?: number;
            },
          ) =>
            ({
              instanceId: claudeId,
              driver: "claudeAgent",
              status: "ready",
              enabled: true,
              installed: true,
              auth: {
                status: "authenticated",
                type: "claudeai",
                email: options?.email ?? "alice@example.com",
              },
              checkedAt: "2026-08-01T00:00:00.000Z",
              // Production wire shape (`ws.ts:3215`): config stream carries full models +
              // catalogDigest, while workspace RPC replies send `models: []` and omit catalogDigest.
              models: sparseReply
                ? []
                : [
                    {
                      slug: options?.modelSlug ?? "claude-sonnet-4-6",
                      name: options?.modelSlug ?? "Claude Sonnet 4.6",
                      isCustom: false,
                    },
                  ],
              slashCommands: [],
              skills: [],
              ...(sparseReply ? {} : { catalogDigest: "digest-1" }),
              ...(options?.workspaceBasisDigest === undefined
                ? {}
                : { workspaceBasisDigest: options.workspaceBasisDigest }),
              ...(options?.workspaceBasisEpoch === undefined
                ? {}
                : { workspaceBasisEpoch: options.workspaceBasisEpoch }),
              ...(options?.workspaceBasisRevision === undefined
                ? {}
                : { workspaceBasisRevision: options.workspaceBasisRevision }),
              workspaceRescannedAt,
              ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
            }) as unknown as ServerProviderEntry;
          const makeConfig = (
            workspaceRescannedAt: string,
            options?: {
              readonly modelSlug?: string;
              readonly email?: string;
              readonly workspaceBasisDigest?: string;
              readonly workspaceBasisEpoch?: string;
              readonly workspaceBasisRevision?: number;
            },
          ): ServerConfig =>
            ({
              ...CONFIG,
              environment: {
                ...CONFIG.environment,
                capabilities: { providerWorkspaceSnapshotsOnDemand: true },
              },
              providers: [makeProvider(workspaceRescannedAt, undefined, false, options)],
            }) as unknown as ServerConfig;
          const makeWorkspaceRow = (cmd: string) => ({
            cwd,
            checkedAt: "2026-08-01T00:01:00.000Z",
            slashCommands: [{ name: cmd }],
            skills: [],
          });

          for (const order of [
            "push-first",
            "reply-first",
            "fresh-basis-change-push-first",
            "fresh-basis-change-reply-first",
            "reply-first-intermediate-push",
            "roundtrip-rejects-older-revision",
            "superseded",
          ] as const) {
            const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
            const replyDeferred = yield* Deferred.make<{
              readonly providers: ReadonlyArray<ServerProviderEntry>;
            }>();
            const rpcEntered = yield* Deferred.make<void>();
            const client = {
              [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
              [WS_METHODS.serverRefreshProviders]: () =>
                Deferred.succeed(rpcEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(replyDeferred)),
                ),
            } as unknown as WsRpcProtocolClient;
            const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: TARGET,
              state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
              session: yield* SubscriptionRef.make(Option.some(session(client))),
              prepared: yield* SubscriptionRef.make(
                Option.some<PreparedConnection>({
                  environmentId: TARGET.environmentId,
                  label: TARGET.label,
                  httpBaseUrl: "http://localhost:3773",
                  socketUrl: "ws://localhost:3773",
                  httpAuthorization: null,
                  target: TARGET,
                }),
              ),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
            const runStream: Environments["runStream"] = (_envId, stream) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              );
            const run: Environments["run"] = (_envId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              );
            const environments = EnvironmentRegistry.EnvironmentRegistry.of({
              run,
              runStream,
              followStream: runStream,
              stateChanges: () => Stream.never,
              retryNow: () => Effect.void,
            } as unknown as Environments);
            const cache = Persistence.EnvironmentCacheStore.of({
              loadShell: () => Effect.succeedNone,
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
              loadServerConfig: () => Effect.succeedNone,
              saveServerConfig: () => Effect.void,
              loadVcsRefs: () => Effect.succeedNone,
              saveVcsRefs: () => Effect.void,
              removeVcsRefs: () => Effect.void,
              clearVcsRefs: () => Effect.void,
              clear: () => Effect.void,
            });
            const runtime = Atom.runtime(
              Layer.mergeAll(
                Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
                Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((request) =>
                    Effect.succeed(
                      HttpClientResponse.fromWeb(
                        request,
                        Response.json({
                          authenticated: true,
                          auth: {
                            policy: "remote-reachable",
                            bootstrapMethods: [],
                            sessionMethods: [],
                            sessionCookieName: "t3",
                          },
                          scopes: [AuthOrchestrationReadScope],
                        }),
                      ),
                    ),
                  ),
                ),
                Layer.succeed(Persistence.EnvironmentCacheStore, cache),
              ),
            );
            const isFreshBasisChange =
              order === "fresh-basis-change-push-first" ||
              order === "fresh-basis-change-reply-first" ||
              order === "reply-first-intermediate-push";
            const isRevisionOrder =
              order === "reply-first-intermediate-push" ||
              order === "roundtrip-rejects-older-revision";
            const initialOptions = isRevisionOrder
              ? {
                  workspaceBasisDigest: "basis-t1",
                  workspaceBasisEpoch: "epoch-1",
                  workspaceBasisRevision: order === "roundtrip-rejects-older-revision" ? 2 : 1,
                }
              : isFreshBasisChange
                ? { workspaceBasisDigest: "basis-t1" }
                : undefined;
            const initialConfigValueAtom = Atom.make<ServerConfig | null>(null);
            const atoms = createServerEnvironmentAtoms(runtime, {
              initialConfigValueAtom: () => initialConfigValueAtom,
            });
            const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (reg) =>
              Effect.sync(() => reg.dispose()),
            );
            const configAtom = atoms.configValueAtom(TARGET.environmentId);
            yield* AtomRegistry.mount(registry, configAtom);
            const configUpdates = AtomRegistry.toStream(registry, configAtom);
            const waitForStamp = (stamp: string) =>
              configUpdates.pipe(
                Stream.filter((config) => config?.providers[0]?.workspaceRescannedAt === stamp),
                Stream.runHead,
              );
            const waitForRevision = (revision: number) =>
              configUpdates.pipe(
                Stream.filter(
                  (config) => config?.providers[0]?.workspaceBasisRevision === revision,
                ),
                Stream.runHead,
              );
            // Deliver initial live config at T1.
            yield* Queue.offer(
              events,
              snapshotEvent(makeConfig("2026-08-01T00:00:00.000Z", initialOptions)),
            );
            yield* waitForStamp("2026-08-01T00:00:00.000Z");

            const refreshFiber = yield* Effect.promise((signal) =>
              runAtomCommand(
                registry,
                atoms.refreshProviders,
                {
                  environmentId: TARGET.environmentId,
                  input: {
                    instanceId: claudeId,
                    cwd,
                    ...(isFreshBasisChange ? { fresh: true } : {}),
                  },
                },
                { reportFailure: false, reportDefect: false, signal },
              ),
            ).pipe(Effect.forkScoped);
            const enteredOrFailed = yield* Effect.raceFirst(
              Deferred.await(rpcEntered).pipe(Effect.as("entered" as const)),
              Fiber.join(refreshFiber).pipe(Effect.map((result) => ({ failed: result }))),
            );
            expect(enteredOrFailed).toBe("entered");

            const changedBasisOptions = {
              modelSlug: "claude-opus-4-6",
              email: "bob@example.com",
              workspaceBasisDigest: "basis-t2-changed-machine",
            };
            const replyPayload = {
              providers: [
                makeProvider(
                  "2026-08-01T00:01:00.000Z",
                  [makeWorkspaceRow("fresh-cmd")],
                  true,
                  isFreshBasisChange ? changedBasisOptions : undefined,
                ),
              ],
            };
            if (order === "push-first" || order === "fresh-basis-change-push-first") {
              yield* Queue.offer(
                events,
                snapshotEvent(
                  makeConfig(
                    "2026-08-01T00:01:00.000Z",
                    isFreshBasisChange ? changedBasisOptions : undefined,
                  ),
                ),
              );
              yield* waitForStamp("2026-08-01T00:01:00.000Z");
              yield* Deferred.succeed(replyDeferred, replyPayload);
              yield* Fiber.join(refreshFiber);
              const current = registry.get(configAtom);
              expect(
                current?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd)
                  ?.slashCommands,
              ).toEqual([{ name: "fresh-cmd" }]);
            } else if (order === "reply-first" || order === "fresh-basis-change-reply-first") {
              yield* Deferred.succeed(replyDeferred, replyPayload);
              yield* Fiber.join(refreshFiber);
              // R51: Do not render a reply-first sparse row against the older machine basis before
              // its matching config push arrives (avoids mixing C's compacted row with A/B models).
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd),
              ).toBeUndefined();
              yield* Queue.offer(
                events,
                snapshotEvent(
                  makeConfig(
                    "2026-08-01T00:01:00.000Z",
                    isFreshBasisChange ? changedBasisOptions : undefined,
                  ),
                ),
              );
              yield* waitForStamp("2026-08-01T00:01:00.000Z");
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd)?.slashCommands,
              ).toEqual([{ name: "fresh-cmd" }]);
              // Once the matching T2 push arrives, prePushBasis (T1) is retired so a later revert
              // back to T1 cannot resurrect the T2 snapshot.
              yield* Queue.offer(
                events,
                snapshotEvent(
                  makeConfig(
                    "2026-08-01T00:00:00.000Z",
                    isFreshBasisChange ? { workspaceBasisDigest: "basis-t1" } : undefined,
                  ),
                ),
              );
              yield* waitForStamp("2026-08-01T00:00:00.000Z");
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd),
              ).toBeUndefined();
            } else if (order === "reply-first-intermediate-push") {
              // R50 + R51: C reply (rev 3) arrives before B push (rev 2) and C push (rev 3).
              // Intermediate B push must retain C without rendering C's sparse row against B's
              // machine basis; C push must promote and render it; D push (rev 4) must drop it.
              const cOptions = {
                modelSlug: "claude-opus-4-6",
                email: "bob@example.com",
                workspaceBasisDigest: "basis-c",
                workspaceBasisEpoch: "epoch-1",
                workspaceBasisRevision: 3,
              };
              const bOptions = {
                modelSlug: "claude-opus-4-6",
                email: "bob@example.com",
                workspaceBasisDigest: "basis-b",
                workspaceBasisEpoch: "epoch-1",
                workspaceBasisRevision: 2,
              };
              yield* Deferred.succeed(replyDeferred, {
                providers: [
                  makeProvider(
                    "2026-08-01T00:02:00.000Z",
                    [makeWorkspaceRow("fresh-c")],
                    true,
                    cOptions,
                  ),
                ],
              });
              yield* Fiber.join(refreshFiber);
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd),
              ).toBeUndefined();
              yield* Queue.offer(
                events,
                snapshotEvent(makeConfig("2026-08-01T00:01:00.000Z", bOptions)),
              );
              yield* waitForRevision(2);
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd),
              ).toBeUndefined();
              yield* Queue.offer(
                events,
                snapshotEvent(makeConfig("2026-08-01T00:02:00.000Z", cOptions)),
              );
              yield* waitForRevision(3);
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd)?.slashCommands,
              ).toEqual([{ name: "fresh-c" }]);
              yield* Queue.offer(
                events,
                snapshotEvent(
                  makeConfig("2026-08-01T00:03:00.000Z", {
                    ...cOptions,
                    workspaceBasisDigest: "basis-d",
                    workspaceBasisRevision: 4,
                  }),
                ),
              );
              yield* waitForRevision(4);
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd),
              ).toBeUndefined();
            } else if (order === "roundtrip-rejects-older-revision") {
              // R50 + R51: B(rev 2) -> C(rev 3) -> B(rev 4) with identical digest to B(rev 2) must
              // reject a late reply from rev 2 because replyRev (2) < liveRev (4) in the same epoch.
              yield* Queue.offer(
                events,
                snapshotEvent(
                  makeConfig("2026-08-01T00:00:00.000Z", {
                    modelSlug: "claude-opus-4-6",
                    workspaceBasisDigest: "basis-c",
                    workspaceBasisEpoch: "epoch-1",
                    workspaceBasisRevision: 3,
                  }),
                ),
              );
              yield* waitForRevision(3);
              yield* Queue.offer(
                events,
                snapshotEvent(
                  makeConfig("2026-08-01T00:00:00.000Z", {
                    workspaceBasisDigest: "basis-t1",
                    workspaceBasisEpoch: "epoch-1",
                    workspaceBasisRevision: 4,
                  }),
                ),
              );
              yield* waitForRevision(4);
              yield* Deferred.succeed(replyDeferred, {
                providers: [
                  makeProvider(
                    "2026-08-01T00:00:00.000Z",
                    [makeWorkspaceRow("stale-b-rev2")],
                    true,
                    {
                      workspaceBasisDigest: "basis-t1",
                      workspaceBasisEpoch: "epoch-1",
                      workspaceBasisRevision: 2,
                    },
                  ),
                ],
              });
              yield* Fiber.join(refreshFiber);
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd),
              ).toBeUndefined();
            } else {
              // Unrelated superseding update T3 arrives before the delayed T2 reply.
              yield* Queue.offer(events, snapshotEvent(makeConfig("2026-08-01T00:05:00.000Z")));
              yield* waitForStamp("2026-08-01T00:05:00.000Z");
              yield* Deferred.succeed(replyDeferred, replyPayload);
              yield* Fiber.join(refreshFiber);
              expect(
                registry
                  .get(configAtom)
                  ?.providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd),
              ).toBeUndefined();
            }
          }
        }),
      ),
  );
});
