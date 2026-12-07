// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveBinary } from "./CanicodeNativeBinary.ts";
import * as Protocol from "./NativeProtocol.ts";
import { optionsFromEnvironment, type NativeRuntimeOptions } from "./NativeRuntimeConfig.ts";
import { canonicalLoopbackIp, parsePeerUrl } from "./PeerAddress.ts";

const MAX_FRAME = 16 * 1024 * 1024;
const MAX_PENDING = 256;
const SHUTDOWN_GRACE_MS = 3_000;
const PEER_PROXY_OP = "wg.peerProxy";

export class NativeError extends Schema.TaggedError<NativeError>()("NativeError", {
  op: Schema.String,
  reason: Schema.Literals(["unavailable", "transport", "protocol", "native", "busy", "unverified"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.reason === "unverified") {
      return "WireGuard route could not be verified. Build or configure canicode-native, then use an active WireGuard route or HTTPS.";
    }
    return `canicode-native ${this.op}: ${this.reason}.`;
  }
}

type Params = Record<string, unknown>;
type Request = (op: string, params: Params) => Effect.Effect<unknown, NativeError>;
type VerifyInput = {
  readonly url: string;
  readonly allowedCidrs?: ReadonlyArray<string> | undefined;
  readonly wgInterface?: string | undefined;
};
export type MeshPeerProbeInput = Omit<typeof Protocol.peerMeshPingInput.Type, "address"> & {
  readonly address?: string;
};
type Resume = (effect: Effect.Effect<unknown, NativeError>) => void;

const decodeEnvelope = Schema.decodeUnknownResult(Schema.fromJsonString(Protocol.envelope));
const decodePeerProxy = Schema.decodeUnknownEffect(Protocol.wgPeerProxy);
const decodeMeshPingInput = Schema.decodeUnknownEffect(Protocol.peerMeshPingInput);
const decodeFleetixPeers = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const decodeVerifyOutput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Protocol.verifyPeerUrl),
);

const verifyWithBinary = Effect.fn("CanicodeNativeClient.verifyWithBinary")(function* (
  binary: string,
  input: VerifyInput,
) {
  const op = "wg.verifyPeerUrl";
  const { stdout, allowed } = yield* Effect.callback<
    { stdout: string; allowed: boolean },
    NativeError
  >((resume, signal) => {
    const args = ["wg-verify-url", "--url", input.url];
    if (input.wgInterface) args.push("--wg", input.wgInterface);
    for (const cidr of input.allowedCidrs ?? []) args.push("--wg-cidr", cidr);
    NodeChildProcess.execFile(
      binary,
      args,
      { signal, timeout: 1_500, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error === null || error.code === 2)
          resume(Effect.succeed({ stdout, allowed: error === null }));
        else resume(Effect.fail(new NativeError({ op, reason: "transport", cause: error })));
      },
    );
  });
  const result = yield* decodeVerifyOutput(stdout).pipe(
    Effect.mapError((cause) => new NativeError({ op, reason: "protocol", cause })),
  );
  if (result.allowed !== allowed) return yield* new NativeError({ op, reason: "protocol" });
  return result;
});

function makeTransport(
  binary: string | undefined,
  socketPath: string | undefined,
  env: NodeJS.ProcessEnv,
  events: PubSub.PubSub<Protocol.NativeEvent>,
  platform: NodeJS.Platform,
) {
  let connection: ReturnType<typeof open>;
  const stopping = new Set<Promise<void>>();
  let closed = false;
  let nextId = 0;

  function open() {
    let input: NodeStream.Writable;
    let output: NodeStream.Readable;
    let stop: () => void;
    let onError: (listener: (error?: unknown) => void) => void;
    if (socketPath) {
      const socket = NodeNet.createConnection(socketPath);
      input = output = socket;
      stop = () => {
        socket.destroy();
      };
      onError = (listener) => {
        socket.on("error", listener);
      };
    } else if (binary) {
      const child = NodeChildProcess.spawn(binary, ["ipc"], {
        detached: platform !== "win32",
        env,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      input = child.stdin;
      output = child.stdout;
      stop = () => {
        const { pid } = child;
        if (child.exitCode !== null || child.signalCode !== null || pid === undefined) {
          child.stdout.destroy();
          return;
        }
        const { promise, resolve } = Promise.withResolvers<void>();
        stopping.add(promise);
        // @effect-diagnostics globalTimers:off -- The kill deadline must survive Effect scope interruption.
        const killTimer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          if (platform === "win32") {
            child.kill();
            return;
          }
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }, SHUTDOWN_GRACE_MS);
        child.once("exit", () => {
          clearTimeout(killTimer);
          stopping.delete(promise);
          resolve();
        });
        child.stdin.end();
        child.stdout.destroy();
        // On Windows a signal would force termination before the child can handle EOF.
        if (platform !== "win32") child.kill("SIGTERM");
      };
      onError = (listener) => {
        child.on("error", listener);
        input.on("error", listener);
        output.on("error", listener);
      };
    } else {
      return undefined;
    }

    const pending = new Map<string, Resume>();
    const disconnected = Deferred.makeUnsafe<never, NativeError>();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let rest = "";
    let stopped = false;
    function finish(reason: "transport" | "protocol", cause?: unknown) {
      if (stopped) return;
      stopped = true;
      connection = undefined;
      stop();
      const failed = Effect.fail(new NativeError({ op: "ipc", reason, cause }));
      Deferred.doneUnsafe(disconnected, failed);
      for (const resume of pending.values()) resume(failed);
      pending.clear();
    }
    onError((cause) => finish("transport", cause));
    output.once("end", () => finish(rest.length ? "protocol" : "transport"));
    output.once("close", () => finish("transport"));
    output.on("data", (bytes: Uint8Array) => {
      if (stopped) return;
      try {
        const chunk = decoder.decode(bytes, { stream: true });
        let start = 0;
        for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
          if (rest.length + end - start > MAX_FRAME) return finish("protocol");
          const parsed = decodeEnvelope(rest + chunk.slice(start, end));
          rest = "";
          start = end + 1;
          if (Result.isFailure(parsed)) return finish("protocol", parsed.failure);
          const message = parsed.success;
          if ("event" in message) {
            if (!PubSub.publishUnsafe(events, message)) return finish("transport");
          } else {
            const resume = pending.get(message.id);
            pending.delete(message.id);
            resume?.(
              message.ok
                ? Effect.succeed(message.result)
                : Effect.fail(
                    new NativeError({ op: "ipc", reason: "native", cause: message.error }),
                  ),
            );
          }
        }
        rest += chunk.slice(start);
        if (rest.length > MAX_FRAME) finish("protocol");
      } catch (cause) {
        finish("protocol", cause);
      }
    });
    const request: Request = (op, params) =>
      Effect.callback((resume) => {
        try {
          if (stopped) return resume(Effect.fail(new NativeError({ op, reason: "transport" })));
          if (pending.size >= MAX_PENDING || input.writableNeedDrain) {
            return resume(Effect.fail(new NativeError({ op, reason: "busy" })));
          }
          const id = String(++nextId);
          // @effect-diagnostics globalJsonInEffect:off -- The transport converts serialization errors below.
          const line = JSON.stringify({ id, op, params });
          if (Buffer.byteLength(line) > MAX_FRAME) {
            return resume(Effect.fail(new NativeError({ op, reason: "protocol" })));
          }
          pending.set(id, resume);
          try {
            input.write(`${line}\n`, (error) => {
              if (error) finish("transport", error);
            });
          } catch (cause) {
            pending.delete(id);
            finish("transport", cause);
            return resume(Effect.fail(new NativeError({ op, reason: "transport", cause })));
          }
          return Effect.sync(() => {
            pending.delete(id);
          });
        } catch (cause) {
          return resume(Effect.fail(new NativeError({ op, reason: "transport", cause })));
        }
      });

    let proxy: typeof Protocol.wgPeerProxy.Type | undefined;
    const wgPeerProxy = Semaphore.makeUnsafe(1).withPermit(
      Effect.gen(function* () {
        if (stopped) return yield* new NativeError({ op: PEER_PROXY_OP, reason: "transport" });
        if (proxy) return proxy;
        const value = yield* request(PEER_PROXY_OP, {}).pipe(
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => Effect.fail(new NativeError({ op: PEER_PROXY_OP, reason: "transport" })),
          }),
        );
        const handle = yield* decodePeerProxy(value).pipe(
          Effect.mapError(
            (cause) => new NativeError({ op: PEER_PROXY_OP, reason: "protocol", cause }),
          ),
        );
        if (stopped) return yield* new NativeError({ op: PEER_PROXY_OP, reason: "transport" });
        return (proxy = handle);
      }),
    );
    return { request, wgPeerProxy, disconnected, close: () => finish("transport") };
  }

  function getConnection() {
    if (closed) return undefined;
    return (connection ??= open());
  }

  const withConnection = <A>(
    op: string,
    use: (live: NonNullable<ReturnType<typeof open>>) => Effect.Effect<A, NativeError>,
  ) =>
    Effect.suspend(() => {
      try {
        const live = getConnection();
        return live ? use(live) : Effect.fail(new NativeError({ op, reason: "unavailable" }));
      } catch (cause) {
        return Effect.fail(new NativeError({ op, reason: "transport", cause }));
      }
    });

  return {
    request: ((op, params) =>
      withConnection(op, (live) => live.request(op, params))) satisfies Request,
    wgPeerProxy: Effect.fn("CanicodeNativeClient.wgPeerProxy")(function* () {
      return yield* withConnection(PEER_PROXY_OP, (live) => live.wgPeerProxy);
    }),
    close() {
      closed = true;
      connection?.close();
      return Promise.all(stopping);
    },
    subscribeEvents: () =>
      Stream.unwrap(
        Effect.try({
          try: getConnection,
          catch: (cause) => new NativeError({ op: "subscribeEvents", reason: "transport", cause }),
        }).pipe(
          Effect.map((live) =>
            live
              ? Stream.fromPubSub(events).pipe(
                  Stream.interruptWhen(Deferred.await(live.disconnected)),
                )
              : Stream.empty,
          ),
        ),
      ),
  };
}

function makeClient(
  request: Request,
  options: NativeRuntimeOptions,
  wgPeerProxy: () => Effect.Effect<typeof Protocol.wgPeerProxy.Type, NativeError>,
  binary?: string,
  socketPath?: string,
  subscribeEvents: () => Stream.Stream<Protocol.NativeEvent, NativeError> = () => Stream.empty,
  fleetixPeersJson?: string,
) {
  const fleetixPeers =
    fleetixPeersJson === undefined ? undefined : decodeFleetixPeers(fleetixPeersJson);
  function operation<Input extends Params = Params>() {
    return <Output>(name: string, op: string, schema: Schema.Decoder<Output>) => {
      const decode = Schema.decodeUnknownEffect(schema);
      return Effect.fn(`CanicodeNativeClient.${name}`)(function* (params: Input) {
        const value = yield* request(op, params).pipe(
          Effect.timeoutOrElse({
            duration: op === "wg.verifyPeerUrl" ? "1 second" : "15 seconds",
            orElse: () => Effect.fail(new NativeError({ op, reason: "transport" })),
          }),
        );
        return yield* decode(value).pipe(
          Effect.mapError((cause) => new NativeError({ op, reason: "protocol", cause })),
        );
      });
    };
  }
  const empty = operation<Record<string, never>>();
  const health = empty("health", "health", Protocol.health);
  const mesh = empty("peerMeshStatus", "peerMesh.status", Protocol.peerMeshStatus);
  const ping = operation<typeof Protocol.peerMeshPingInput.Type>()(
    "peerMeshPing",
    "peerMesh.ping",
    Protocol.peerMeshPing,
  );
  const verify = operation<VerifyInput>()(
    "verifyPeerUrlIpc",
    "wg.verifyPeerUrl",
    Protocol.verifyPeerUrl,
  );
  const status = operation<{ readonly wgInterface?: string | undefined }>()(
    "wgStatus",
    "wg.status",
    Protocol.wgStatus,
  );
  const pairing = operation<{
    readonly token: string;
    readonly port: number;
    readonly tls?: boolean | undefined;
    readonly wgInterface?: string | undefined;
    readonly hostOverride?: string;
  }>()("wgPairingInfo", "wg.pairingInfo", Protocol.wgPairingInfo);
  const snapshot = operation<{ readonly rootPid?: number }>()(
    "processSnapshotIpc",
    "process.snapshot",
    Protocol.processSnapshot,
  );
  return {
    health: () => health({}),
    verifyPeerUrl: Effect.fn("CanicodeNativeClient.verifyPeerUrl")(function* (input: VerifyInput) {
      const url = parsePeerUrl(input.url);
      if (url?.protocol === "https:") {
        return { allowed: true, transport: "https", diagnostic: "HTTPS" } as const;
      }
      const resolvedIp = url && canonicalLoopbackIp(url.hostname);
      if (resolvedIp) {
        return {
          allowed: true,
          transport: "loopback",
          resolvedIp,
          diagnostic: "Loopback",
        } as const;
      }
      if (!url || (!binary && !socketPath)) {
        return yield* new NativeError({ op: "wg.verifyPeerUrl", reason: "unverified" });
      }
      const params = {
        url: url.origin,
        allowedCidrs: input.allowedCidrs ?? options.allowedCidrs,
        wgInterface: input.wgInterface ?? options.wgInterface,
      };
      return yield* verify(params).pipe(
        Effect.catch((error) => {
          if (error.reason !== "transport" && error.reason !== "unavailable")
            return Effect.fail(error);
          if (binary) return verifyWithBinary(binary, params);
          return Effect.fail(error);
        }),
      );
    }),
    wgPeerProxy,
    allowedCidrs: options.allowedCidrs,
    wgStatus: (input?: { readonly wgInterface?: string }) =>
      status({ wgInterface: input?.wgInterface ?? options.wgInterface }),
    wgPairingInfo: (input: Parameters<typeof pairing>[0]) =>
      pairing({
        ...input,
        wgInterface: input.wgInterface ?? options.wgInterface,
        tls: input.tls ?? options.tls !== undefined,
      }),
    ptySpawn: operation<{
      readonly sessionId: string;
      readonly cwd: string;
      readonly cols: number;
      readonly rows: number;
      readonly shell?: string;
      readonly args?: ReadonlyArray<string>;
      readonly env?: Readonly<Record<string, string>>;
      readonly replaceEnv?: boolean;
    }>()("ptySpawn", "pty.spawn", Protocol.ptySpawn),
    ptyWrite: operation<{ readonly sessionId: string; readonly dataBase64: string }>()(
      "ptyWrite",
      "pty.write",
      Protocol.ptyWrite,
    ),
    ptyResize: operation<{
      readonly sessionId: string;
      readonly cols: number;
      readonly rows: number;
    }>()("ptyResize", "pty.resize", Protocol.ptyResize),
    ptySignal: operation<{
      readonly sessionId: string;
      readonly signal: "SIGHUP" | "SIGINT" | "SIGTERM" | "SIGKILL";
    }>()("ptySignal", "pty.signal", Protocol.ptySignal),
    ptyClose: operation<{ readonly sessionId: string }>()(
      "ptyClose",
      "pty.close",
      Protocol.ptyClose,
    ),
    subscribeEvents,
    processSnapshot: Effect.fn("CanicodeNativeClient.processSnapshot")(function* (
      input: Parameters<typeof snapshot>[0] = {},
    ) {
      if (options.disableProcessMonitor) return { disabled: true, processes: [] };
      return yield* snapshot(input);
    }),
    workspaceList: operation<{ readonly root: string; readonly limit?: number }>()(
      "workspaceList",
      "workspace.list",
      Protocol.workspaceList,
    ),
    workspaceSearch: operation<{
      readonly root: string;
      readonly query: string;
      readonly limit?: number;
    }>()("workspaceSearch", "workspace.search", Protocol.workspaceSearch),
    workspaceWatch: operation<{
      readonly watchId: string;
      readonly roots: ReadonlyArray<string>;
      readonly debounceMs?: number;
    }>()("workspaceWatch", "workspace.watch", Protocol.workspaceWatch),
    workspaceUnwatch: operation<{ readonly watchId: string }>()(
      "workspaceUnwatch",
      "workspace.unwatch",
      Protocol.workspaceUnwatch,
    ),
    workspaceGitStatus: operation<{ readonly root: string }>()(
      "workspaceGitStatus",
      "workspace.gitStatus",
      Protocol.workspaceGitStatus,
    ),
    sqliteHardDeleteThread: operation<{
      readonly dbPath: string;
      readonly threadId: string;
      readonly pruneProjection: string;
      readonly schemaVersion: number;
    }>()("sqliteHardDeleteThread", "sqlite.hardDeleteThread", Protocol.sqliteHardDeleteThread),
    sqliteVacuum: operation<{ readonly dbPath: string }>()(
      "sqliteVacuum",
      "sqlite.vacuum",
      Schema.Null,
    ),
    peerMeshStatus: () => mesh({}),
    peerMeshPing: Effect.fn("CanicodeNativeClient.peerMeshPing")(function* (
      input: MeshPeerProbeInput,
    ) {
      if (input.address === undefined && fleetixPeers && Result.isFailure(fleetixPeers)) {
        return yield* new NativeError({
          op: "peerMesh.ping",
          reason: "protocol",
          cause: fleetixPeers.failure,
        });
      }
      const endpoints = fleetixPeers && Result.isSuccess(fleetixPeers) ? fleetixPeers.success : {};
      const address = input.address ?? endpoints[input.peerId];
      const params = yield* decodeMeshPingInput({ ...input, address }).pipe(
        Effect.mapError(
          (cause) => new NativeError({ op: "peerMesh.ping", reason: "protocol", cause }),
        ),
      );
      return yield* ping(params);
    }),
  };
}

const make = Effect.fn("CanicodeNativeClient.make")(function* (
  options?: NativeRuntimeOptions,
  platformOverride?: NodeJS.Platform,
) {
  const platform = platformOverride ?? (yield* HostProcess.Platform);
  const binary = yield* resolveBinary();
  const env = { ...(yield* HostProcess.Environment) };
  const config = options ?? optionsFromEnvironment(env);
  const socketPath = env.CANICODE_NATIVE_SOCKET?.trim() || undefined;
  if (config.wgInterface !== undefined) env.CANICODE_WG_INTERFACE = config.wgInterface;
  if (config.allowedCidrs !== undefined) env.CANICODE_WG_CIDRS = config.allowedCidrs.join(",");
  if (config.tls) {
    env.CANICODE_TLS_CERT = config.tls.cert;
    env.CANICODE_TLS_KEY = config.tls.key;
  }
  if (config.disableProcessMonitor) env.CANICODE_DISABLE_PROCESS_MONITOR = "1";
  // An unset opt-in lets the native helper activate from a legacy key alone.
  if (config.peerMesh === true) {
    env.CANICODE_PEER_MESH_ENABLED = "1";
  } else if (config.peerMesh === false) {
    env.CANICODE_PEER_MESH_ENABLED = "0";
  }
  const events = yield* PubSub.bounded<Protocol.NativeEvent>(512);
  const transport = makeTransport(binary, socketPath, env, events, platform);
  yield* Effect.addFinalizer(() =>
    Effect.promise(transport.close).pipe(Effect.andThen(PubSub.shutdown(events))),
  );
  return makeClient(
    transport.request,
    config,
    transport.wgPeerProxy,
    binary,
    socketPath,
    transport.subscribeEvents,
    env.CANICODE_FLEETIX_PEERS,
  );
});

export class CanicodeNativeClient extends Context.Service<CanicodeNativeClient>()(
  "t3/native/CanicodeNativeClient",
  { make },
) {
  static readonly layer = (options?: NativeRuntimeOptions) =>
    Layer.effect(CanicodeNativeClient, make(options));

  static readonly layerDisabled = Layer.succeed(
    CanicodeNativeClient,
    makeClient(
      (op) => Effect.fail(new NativeError({ op, reason: "unavailable" })),
      { disableProcessMonitor: true },
      () => Effect.fail(new NativeError({ op: PEER_PROXY_OP, reason: "unavailable" })),
    ),
  );
}
