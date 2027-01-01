import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { LOCAL_DEVICE_HOST_ID, type ServerSettings } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { HttpServerRequest } from "effect/http";
import type * as Socket from "effect/socket/Socket";
import { ChildProcess } from "effect/process";
import * as NodeNet from "node:net";

import {
  ANDROID_SHARE_POLICY_PARSE_OPTIONS,
  AndroidSharePolicySchema,
  type AndroidShareAdvertisedState,
  type AndroidSharePolicy,
} from "../../../../packages/contracts/src/androidShare.ts";
import * as ServerActivity from "../background/ServerActivity.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type {
  AndroidShareAdbEndpoint,
  AndroidShareCloseReason,
  AndroidShareDeviceHost,
  AndroidShareTransportSession,
} from "./androidShareContracts.ts";

const decodePolicy = Schema.decodeOption(
  Schema.fromJsonString(AndroidSharePolicySchema),
  ANDROID_SHARE_POLICY_PARSE_OPTIONS,
);

// `version` runs locally. Never start, query or reconfigure the user's adb server.
const platformToolsAvailable = Effect.gen(function* () {
  const home = yield* Config.String("ANDROID_HOME").pipe(Config.withDefault(""));
  const sdk = home || (yield* Config.String("ANDROID_SDK_ROOT").pipe(Config.withDefault("")));
  const adb = sdk ? `${sdk}/platform-tools/adb` : "adb";
  const probe = yield* ChildProcess.make(adb, ["version"], { stderr: "ignore" });
  const output = yield* probe.stdout.pipe(Stream.decodeText(), Stream.mkString);
  const version = /^Android Debug Bridge version [^\n]+\nVersion (\d+)\./.exec(output);
  return (yield* probe.exitCode) === 0 && Number(version?.[1]) >= 30;
}).pipe(
  Effect.timeout("3 seconds"),
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.orElseSucceed(() => false),
);

function settingsBlocker(policy: AndroidSharePolicy, settings: ServerSettings) {
  if (!settings.enableDeviceSupport || !settings.enableAgentDeviceAccess) {
    return "Device support and agent device access must both be enabled.";
  }
  const collides = (host: { readonly id: string }) => host.id === policy.peerId;
  if (
    policy.peerId === LOCAL_DEVICE_HOST_ID ||
    settings.deviceHosts.some(collides) ||
    settings.simlockDeviceHosts.some(collides)
  ) {
    return "The Android share host ID is already in use.";
  }
  return null;
}

// The WebSocket writer queues synchronously. Bound its underlying TCP queue before pulling
// more from adb. NodeSocket.fromDuplex handles drain in the other direction.
const drained = (connection: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    if (connection.destroyed || !connection.writableNeedDrain) return resume(Effect.void);
    const cleanup = () => connection.off("drain", done).off("close", done);
    const done = () => {
      cleanup();
      resume(Effect.void);
    };
    connection.once("drain", done).once("close", done);
    return Effect.sync(cleanup);
  });

// Wireless debugging starts with the tool's A_CNXN and adbd's A_STLS, never a plaintext
// A_AUTH or a caller-selected protocol. TCP reads and WS frames can split either header.
const pump = Effect.fnUntraced(function* (
  reader: Socket.Reader,
  writer: Socket.Writer,
  command: "CNXN" | "STLS",
  backpressure: Effect.Effect<void> = Effect.void,
) {
  const header = Buffer.alloc(24);
  let received = 0;
  while (true) {
    const chunks = yield* reader.pull;
    for (let chunk of chunks) {
      if (typeof chunk === "string") return;
      if (received < header.length) {
        const n = Math.min(header.length - received, chunk.byteLength);
        header.set(chunk.subarray(0, n), received);
        received += n;
        if (received < header.length) continue;
        if (
          header.toString("latin1", 0, 4) !== command ||
          header.readUInt32LE(20) !== ~header.readUInt32LE(0) >>> 0 ||
          header.readUInt32LE(12) > (command === "CNXN" ? 4096 : 0)
        ) {
          return;
        }
        yield* writer.write(header);
        chunk = chunk.subarray(n);
      }
      if (chunk.byteLength) yield* writer.write(chunk);
      yield* backpressure;
    }
  }
});

const listen = Effect.fnUntraced(function* (stop: (reason: AndroidShareCloseReason) => void) {
  const accepted = yield* Deferred.make<NodeNet.Socket>();
  let tool: NodeNet.Socket | undefined;
  let closed = false;
  const listener = NodeNet.createServer({ pauseOnConnect: true }, (socket) => {
    if (tool || closed) return socket.destroy();
    tool = socket;
    listener.close();
    socket.on("error", lost).once("close", lost);
    Deferred.doneUnsafe(accepted, Effect.succeed(socket));
  });
  const lost = () => stop("transport_closed");
  const close = () => {
    closed = true;
    if (listener.listening) listener.close();
    tool?.destroy();
  };
  yield* Effect.addFinalizer(() => Effect.sync(close));
  const port = yield* Effect.callback<number, "listen_failed">((resume) => {
    listener.on("error", () => {
      lost();
      resume(Effect.fail("listen_failed"));
    });
    listener.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      if (closed) return listener.close();
      const address = listener.address();
      if (!address || typeof address === "string") return resume(Effect.fail("listen_failed"));
      resume(Effect.succeed(address.port));
    });
  });
  const endpoint: AndroidShareAdbEndpoint = {
    host: "127.0.0.1",
    port,
    serial: `127.0.0.1:${port}`,
  };
  return { endpoint, accepted: Deferred.await(accepted) };
});

type HostHooks = Pick<AndroidShareDeviceHost, "attachTransportSession" | "detachTransportSession">;

type Admission = Pick<AndroidShareTransportSession, "sessionId" | "proofKeyThumbprint"> & {
  readonly connection: NodeNet.Socket;
  readonly upgrade: HttpServerRequest.HttpServerRequest["upgrade"];
  readonly expiresAtMs: number;
  readonly invalidated: Effect.Effect<void>;
};

export class AndroidShare extends Context.Service<
  AndroidShare,
  {
    readonly policy: AndroidSharePolicy | null;
    readonly disabledReason: Effect.Effect<string | null>;
    readonly activeSession: Effect.Effect<AndroidShareTransportSession | null>;
    readonly advertisedState: Effect.Effect<AndroidShareAdvertisedState | null>;
    readonly serve: (
      input: Admission,
    ) => Effect.Effect<
      "closed" | "disabled" | "expired" | "busy",
      Effect.Error<Admission["upgrade"]> | Socket.SocketError | "listen_failed"
    >;
    readonly stop: (reason: AndroidShareCloseReason) => Effect.Effect<void>;
  }
>()("t3/device/AndroidShare") {}

export const make = Effect.fnUntraced(function* (
  options: {
    readonly host?: HostHooks;
    readonly environment?: Record<string, string>;
    readonly checkPlatformTools?: Effect.Effect<boolean>;
  } = {},
) {
  const settings = yield* ServerSettingsService;
  // An explicitly empty value is malformed, not an opt-out.
  const provider = ConfigProvider.fromEnv({ env: options.environment, preserveEmptyStrings: true });
  const raw = yield* Config.option(Config.String("CANICODE_ANDROID_SHARE_POLICY"))
    .parse(provider)
    .pipe(Effect.orElseSucceed(() => Option.some("")));
  const policy = Option.getOrNull(Option.flatMap(raw, decodePolicy));
  const probe =
    options.checkPlatformTools ??
    platformToolsAvailable.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
  let unavailable: string | null = null;
  if (!policy && Option.isSome(raw)) unavailable = "Invalid Android sharing policy.";
  if (policy && !(yield* probe))
    unavailable = "Android SDK Platform-Tools 30 or later are required.";
  const disabledReason =
    policy && !unavailable
      ? settings.getSettings.pipe(
          Effect.map((value) => settingsBlocker(policy, value)),
          Effect.orElseSucceed(() => "Device settings are unavailable."),
        )
      : Effect.succeed(unavailable);

  let live: AndroidShareTransportSession | null = null;
  let pending: Deferred.Deferred<AndroidShareCloseReason> | undefined;
  const stop = (reason: AndroidShareCloseReason) =>
    Effect.sync(() => {
      if (pending) Deferred.doneUnsafe(pending, Effect.succeed(reason));
    });
  yield* Effect.addFinalizer(() => stop("server_shutdown"));

  const activeSession = Effect.map(Clock.currentTimeMillis, (now) =>
    live && pending && !Deferred.isDoneUnsafe(pending) && Date.parse(live.expiresAt) > now
      ? live
      : null,
  );
  const advertisedState = Effect.gen(
    function* (): Effect.fn.Return<AndroidShareAdvertisedState | null> {
      if (!policy) return null;
      const reason = yield* disabledReason;
      const session = reason ? null : yield* activeSession;
      return {
        deviceId: policy.peerId,
        policy: {
          origin: policy.origin,
          projectLabel: policy.projectLabel,
          model: policy.model,
          sessionDurationSeconds: policy.sessionDurationSeconds,
          enabled: reason === null,
          disabledReason: reason,
        },
        lifecycleState: session ? "ready" : "not_sharing",
        activeSessionExpiresAt: session?.expiresAt ?? null,
        eligibilityBlockers: [],
        owner: null,
        reservation: null,
        queue: [],
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      };
    },
  );

  const serve = Effect.fnUntraced(function* (input: Admission) {
    if (!policy) return "disabled" as const;
    // Subscribe before the final settings read. No consent change can fall into the upgrade gap.
    const changes = yield* settings.subscribeChanges;
    if (yield* disabledReason) return "disabled" as const;
    const now = yield* Clock.currentTimeMillis;
    const deadline = Math.min(input.expiresAtMs, now + policy.sessionDurationSeconds * 1000);
    if (!(deadline > now)) return "expired" as const;
    const ended = Deferred.makeUnsafe<AndroidShareCloseReason>();
    const end = (reason: AndroidShareCloseReason) => {
      Deferred.doneUnsafe(ended, Effect.succeed(reason));
    };
    let reason: AndroidShareCloseReason = "server_shutdown";
    let attached = false;
    const reserved = yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (pending) return false;
        pending = ended;
        return true;
      }),
      (held) =>
        Effect.sync(() => {
          if (held) pending = undefined;
        }),
    );
    if (!reserved) return "busy" as const;
    yield* Effect.addFinalizer(() =>
      attached && options.host
        ? options.host.detachTransportSession(policy.peerId, reason)
        : Effect.void,
    );
    // Own the raw socket before upgrade: a stalled handshake may never yield a reader.
    const lost = () => end("transport_closed");
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        live = null;
        input.connection.off("close", lost).off("error", lost).destroy();
      }),
    );
    input.connection.once("close", lost).once("error", lost);
    if (input.connection.destroyed) return "closed" as const;

    const run = Effect.gen(function* () {
      const client = yield* input.upgrade;
      const phone = yield* client.reader;
      const writer = yield* client.writer;
      const listener = yield* listen(end);
      if ((yield* Clock.currentTimeMillis) >= deadline) return "expired" as const;
      if (Deferred.isDoneUnsafe(ended)) return yield* Deferred.await(ended);
      if (input.connection.destroyed) return "transport_closed" as const;
      const session: AndroidShareTransportSession = {
        deviceId: policy.peerId,
        sessionId: input.sessionId,
        proofKeyThumbprint: input.proofKeyThumbprint,
        peerIp: policy.phoneAddress,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(deadline)),
        adbEndpoint: listener.endpoint,
        close: (why) => Effect.sync(() => end(why)),
      };
      const relay = Effect.gen(function* () {
        // ADB speaks first. Reject phone frames before the local tool connects.
        const socket = yield* Effect.raceFirst(listener.accepted, phone.pull.pipe(Effect.as(null)));
        if (!socket) return;
        const local = yield* NodeSocket.fromDuplex(Effect.succeed(socket), {
          disableReconnects: true,
        });
        const reader = yield* local.reader;
        const output = yield* local.writer;
        yield* Effect.raceFirst(
          pump(reader, writer, "CNXN", drained(input.connection)),
          pump(phone, output, "STLS"),
        );
      });
      const attach = options.host
        ? options.host.attachTransportSession(policy, session).pipe(Effect.andThen(Effect.never))
        : Effect.never;
      live = session;
      attached = true;
      return yield* Effect.raceFirst(relay, attach).pipe(
        Effect.ignore,
        Effect.as("transport_closed" as const),
        ServerActivity.track,
      );
    });
    // Cancellation covers setup as well as the live relay. Only the latter holds activity.
    reason = yield* Effect.raceAllFirst([
      Deferred.await(ended),
      input.invalidated.pipe(Effect.as("session_invalidated" as const)),
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((time) => Effect.sleep(Math.max(0, deadline - time))),
        Effect.as("expired" as const),
      ),
      changes.pipe(
        Stream.filter((value) => settingsBlocker(policy, value) !== null),
        Stream.runHead,
        Effect.flatMap((change) =>
          Option.isSome(change) ? Effect.succeed("eligibility_lost" as const) : Effect.never,
        ),
      ),
      run,
    ]);
    return "closed" as const;
  }, Effect.scoped);

  return AndroidShare.of({ policy, disabledReason, activeSession, advertisedState, serve, stop });
});

export const layer = Layer.effect(AndroidShare, make());
