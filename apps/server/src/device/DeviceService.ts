// @effect-diagnostics-next-line nodeBuiltinImport:off - Lease validation needs the exact child PID, stdin lifetime and exit versus close events.
import * as NodeChildProcess from "node:child_process";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { deviceDeadline } from "./DeviceDeadline.ts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ServerActivity from "../background/ServerActivity.ts";
import {
  type DeviceActionInput,
  type DeviceCloseInput,
  type DeviceConfigureInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceError,
  DeviceHostId,
  DeviceId,
  DeviceHostUnavailableError,
  DeviceNotFoundError,
  DeviceOperationError,
  type DeviceOpenInput,
  type DevicePlatform,
  DevicePlatformUnavailableError,
  type DeviceServiceState as BaseDeviceServiceState,
  type DeviceMobileError,
  type DeviceSelection,
  DeviceSelectionMeta,
  type DeviceToolOpenResult,
  DeviceToolUnavailableError,
  type DeviceSession,
  type DeviceShutdownInput,
  type DeviceSummary,
  type DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  type DeviceSimlockIdentityInput,
  type DeviceHostConfig,
  type SimlockDeviceHostConfig,
  type SshDeviceHostConfig,
  type DeviceHostSummary,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
  type ThreadId,
} from "@t3tools/contracts";
import { extractPng } from "@t3tools/shared/png";
import { SshCommandError } from "@t3tools/ssh/errors";
import * as FileSystem from "effect/FileSystem";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Path from "effect/Path";
import {
  DeviceToolchainInstallError,
  ensureAgentDevice,
  ensureDeviceHub,
} from "./DeviceToolchain.ts";
import {
  agentDeviceCloseOutcome,
  androidSessionBackend,
  bindAgentDeviceLauncher,
  ensureAgentDeviceShim,
  pruneAgentDeviceLaunchers,
  type SessionCommandBackend,
} from "./AgentDeviceShim.ts";
import { transportPin } from "./AndroidTransportGuard.ts";
import { X86SimAgentAdapter } from "./X86SimAgentAdapter.ts";
import * as ServerConfig from "../config.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerSettings from "../serverSettings.ts";
import { isLocalSshDeviceHost, remoteSshDeviceHosts } from "./localSshDeviceHost.ts";

import { readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";
import { SSH_AVD_MANAGER_MISSING } from "./sshDeviceScript.ts";
import * as SimlockDeviceHost from "./SimlockDeviceHost.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as LocalDeviceHost from "./LocalDeviceHost.ts";
import {
  avdResourceId,
  checkEmulatorBoot,
  discoverMobile,
  mobileHostId,
  reconcileMobileRoutes,
  runningAvdName,
  workerSerial,
  type MobileDiscovery,
  type MobileRoute,
} from "./DeviceHubOperations.ts";
import * as AndroidShare from "./AndroidShareDeviceHost.ts";
import { AndroidShareAdvertisedState } from "../../../../packages/contracts/src/androidShare.ts";

// DeviceServiceState and device_list both preserve hostStatuses on the wire.
// The phone's status detail carries only the public, schema-checked snapshot.
const encodeShare = Schema.encodeSync(Schema.fromJsonString(AndroidShareAdvertisedState));

type DeviceServiceState = BaseDeviceServiceState & {
  readonly androidShares?: ReadonlyArray<AndroidShareAdvertisedState>;
};

const isShare = (host: DeviceHost.DeviceHost["Service"]): host is AndroidShare.Service =>
  "hostKind" in host && host.hostKind === "android_share";

export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

const isSshCommandError = Schema.is(SshCommandError);

// Only these lines, printed by the bootstrap script itself, are safe to expose from stderr.
const sshProbePrerequisites = new Map([
  [
    "Node is missing from the non-interactive SSH PATH",
    "Connected over SSH, but Node is not on this host's PATH for non-interactive SSH commands.",
  ],
  [
    "Node 22.12 or newer is required on the device host.",
    "Connected over SSH, but this host's Node is older than 22.12. Install Node 22.12 or newer.",
  ],
  [
    "npm is missing from the non-interactive SSH PATH.",
    "Connected over SSH, but npm is not on this host's PATH for non-interactive SSH commands.",
  ],
]);

const sshProbeFailureMessage = (error: DeviceHost.DeviceHostError): string => {
  if (SshDeviceHost.isSshConnectError(error.cause)) return error.cause.message;
  const windows = SshDeviceHost.isSshWindowsHostError(error.cause) ? error.cause : null;
  const cause = windows ? windows.cause : error.cause;
  if (
    !isSshCommandError(cause) ||
    cause.exitCode === null ||
    cause.exitCode < 1 ||
    (cause.exitCode > 254 && cause.exitCode !== 9009)
  )
    return "Could not connect to this host over SSH.";

  const prerequisite =
    cause.exitCode === 1
      ? cause.stderr
          .split(/\r?\n/u)
          .map((line) => sshProbePrerequisites.get(line.trim()))
          .find((message) => message !== undefined)
      : undefined;
  if (prerequisite) return prerequisite;
  if (windows) return windows.message;

  return `Connected over SSH, but the device host check failed (exit code ${cause.exitCode}).`;
};

const isToolchainInstallError = Schema.is(DeviceToolchainInstallError);

const actionableHostFailure = (error: DeviceHost.DeviceHostError): string | undefined => {
  if (error.step === "probe") return sshProbeFailureMessage(error);
  if (isToolchainInstallError(error.cause) && error.cause.reason === "npm_not_found")
    return error.cause.message;
  return undefined;
};

export interface DeviceScreenshot {
  readonly device: DeviceSummary;
  readonly png: Uint8Array;
}

export interface DeviceReadiness extends DeviceHost.DeviceHostReady {
  readonly hostId: DeviceHostId;
  readonly androidShare?: Pick<AndroidShare.Service, "use">;
}

export interface DeviceAgentReadiness extends DeviceReadiness {
  /** Null when each device has its own daemon; see `DeviceOperations.agentEndpoint`. */
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
}

const DeviceHostName = Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) });
const hostName = (host: typeof DeviceHostName.Type) => host.label ?? `host ${host.id}`;

export class DeviceHostAmbiguousError extends Schema.TaggedError<DeviceHostAmbiguousError>()(
  "DeviceHostAmbiguousError",
  { deviceId: DeviceId, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is on more than one host: ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceOnOtherHostError extends Schema.TaggedError<DeviceOnOtherHostError>()(
  "DeviceOnOtherHostError",
  { deviceId: DeviceId, host: DeviceHostName, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not on ${hostName(this.host)}. It is on ${this.hosts.map(hostName).join(", ")}.`;
  }
}

type PolicyCode = Exclude<DeviceMobileError["code"], "unsupported_capability">;
const mobileFailure = (code: PolicyCode) =>
  new DeviceToolUnavailableError({
    reason:
      code === "device_disconnected"
        ? "Device disconnected. This session ended; call device_open again."
        : `Mobile device unavailable: ${code}.`,
    mobile:
      code === "device_disconnected"
        ? { code, retryable: true, sessionEnded: true }
        : { code, retryable: !code.startsWith("invalid_"), sessionEnded: false },
  });

const policyError = Schema.is(
  Schema.Struct({
    schema: Schema.Literal(1),
    action: Schema.Literal("error"),
    code: Schema.Literals([
      "invalid_request",
      "invalid_config",
      "invalid_schema",
      "unavailable",
      "offline",
      "unauthorized",
      "target_not_found",
      "ambiguous_target",
      "device_locked",
      "device_busy",
      "identity_conflict",
      "inventory_incomplete",
      "internal",
    ]),
  }),
);
const isDecision = Schema.is(DeviceSelectionMeta);
const isToolFailure = Schema.is(DeviceToolUnavailableError);
const inventoryFingerprint = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Allocate on the device host, not in a server instance. All connection aliases,
// platforms and server restarts share one atomic counter in the device user's home.
const allocateRevision = String.raw`
const path = require("node:path");
const dir = path.join(require("node:os").homedir(), ".t3", "device");
require("node:fs").mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new (require("node:sqlite").DatabaseSync)(path.join(dir, "inventory.sqlite"));
db.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS counter (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)");
const row = db.prepare("INSERT INTO counter VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET revision=max(revision+1, excluded.revision) RETURNING revision").get(Number(process.argv[1]));
db.close();
console.log(row.revision);`;

interface MobileLease {
  readonly resourceId: string;
  readonly lost: AbortSignal;
  readonly release: () => Promise<void>;
}

interface Inventory {
  readonly schema: 1;
  readonly hostId: string;
  readonly revision: number;
  readonly devices: readonly MobileRoute["row"][];
  readonly complete: boolean;
}

type StartFragpipe = (
  binary: string,
  args: string[],
  options: { cwd: string },
) => NodeChildProcess.ChildProcess &
  Pick<NodeChildProcess.ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr">;

const fragpipePath =
  /^\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-fragpipe(?:-[\w.+-]+)?\/bin\/fragpipe$/;

/** Resolve the server's package once, before any thread supplies a working directory. */
export const packagedFragpipe = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return undefined;
  const binary = (yield* HostProcess.Environment).CANICODE_FRAGPIPE_BIN;
  if (!binary || !fragpipePath.test(binary)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.realPath(binary)) !== binary) return undefined;
  const info = yield* fs.stat(binary);
  return info.type === "File" && (info.mode & 0o111) !== 0 ? binary : undefined;
}).pipe(Effect.orElseSucceed(() => undefined));

export function makeFragpipe(binary: string, start: StartFragpipe = NodeChildProcess.spawn) {
  const run = async (args: string[], cwd: string, inventory?: Inventory, resourceId?: string) => {
    if (!fragpipePath.test(binary)) throw mobileFailure("unavailable");
    const child = start(binary, args, { cwd });
    const receipt = Promise.withResolvers<unknown>();
    const closed = Promise.withResolvers<boolean>();
    const lost = new AbortController();
    let response: unknown;
    let buffer = "";
    let releasing = false;
    let failed = false;
    const fail = (code: PolicyCode = "unavailable") => {
      if (releasing) return;
      lost.abort(mobileFailure("device_disconnected").mobile);
      receipt.reject(mobileFailure(code));
    };
    const cancelDeadline = deviceDeadline(10000, () => fail());
    const stop = async () => {
      if (releasing) return closed.promise;
      releasing = true;
      child.stdin.end();
      const cancelKill = deviceDeadline(1000, () => {
        failed = true;
        child.kill("SIGKILL");
        closed.resolve(false);
      });
      const confirmed = await closed.promise;
      cancelKill();
      return confirmed;
    };
    const lease: MobileLease = {
      resourceId: resourceId ?? "",
      lost: lost.signal,
      async release() {
        if (!(await stop())) throw mobileFailure("device_disconnected");
      },
    };
    child.stderr.resume();
    const ioFailed = () => {
      failed = true;
      fail();
    };
    child.on("error", ioFailed);
    child.stdin.on("error", ioFailed);
    child.stdout.on("error", ioFailed);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (response !== undefined || buffer.length + chunk.length > 16384) return ioFailed();
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      if (buffer.indexOf("\n") !== buffer.length - 1) return fail();
      try {
        response = JSON.parse(buffer);
      } catch {
        return fail();
      }
      if (!resourceId) return;
      if (
        !response ||
        typeof response !== "object" ||
        !("schema" in response) ||
        response.schema !== 1 ||
        !("status" in response)
      )
        return fail();
      if (
        response.status === "error" &&
        Object.keys(response).length === 3 &&
        "code" in response &&
        response.code === "device_busy"
      )
        return fail("device_busy");
      if (
        response.status !== "acquired" ||
        Object.keys(response).length !== 4 ||
        !("pid" in response) ||
        !child.pid ||
        response.pid !== child.pid ||
        !("resourceId" in response) ||
        response.resourceId !== resourceId ||
        child.exitCode !== null ||
        child.signalCode !== null
      )
        return fail();
      receipt.resolve(lease);
    });
    if (resourceId) {
      child.stdout.once("end", () => fail());
      child.stdout.once("close", () => fail());
      // Exit can precede the final read of a busy receipt.
      child.once("exit", () => {
        if (response !== undefined) fail();
      });
    }
    child.once("close", (code) => {
      closed.resolve(
        releasing && !failed && !lost.signal.aborted && child.stdin.writableFinished && code === 0,
      );
      if (resourceId) return fail();
      if (policyError(response) && Object.keys(response).length === 3) return fail(response.code);
      if (code !== 0 || !isDecision(response) || Object.keys(response).length !== 7) return fail();
      receipt.resolve(response);
    });
    try {
      if (inventory) child.stdin.end(JSON.stringify(inventory) + "\n");
      const value = await receipt.promise;
      if (lost.signal.aborted) throw mobileFailure("unavailable");
      return value;
    } catch (error) {
      await stop();
      throw error;
    } finally {
      cancelDeadline();
    }
  };
  return {
    decide: (
      inventory: Inventory,
      platform: DevicePlatform,
      selection: DeviceSelection,
      cwd: string,
    ) => {
      const args = ["mobile-target", "--inventory", "-", "--platform", platform, "--json"];
      for (const key of ["target", "transport", "serial", "model", "avd", "simulator"] as const) {
        if (selection[key] !== undefined) args.push(`--${key}`, selection[key]);
      }
      if (selection.bootTimeoutSeconds !== undefined)
        args.push("--boot-timeout-seconds", String(selection.bootTimeoutSeconds));
      if (selection.preferSerials?.length === 0) args.push("--clear-prefer-serials");
      for (const serial of selection.preferSerials ?? []) args.push("--prefer-serial", serial);
      return run(args, cwd, inventory) as Promise<DeviceSelectionMeta>;
    },
    hold: async (resourceId: string) => {
      try {
        return (await run(
          ["mobile-lease", "hold", "--resource-id", resourceId, "--json"],
          "/",
          undefined,
          resourceId,
        )) as MobileLease;
      } catch (error) {
        if (isToolFailure(error) && error.mobile?.code === "device_busy") return null;
        throw error;
      }
    },
  };
}

/** The host registry provides the authoritative share queue and worker inventory.
 * Absent or unreconciled share state blocks physical selection, not emulators. */
export class MobileDevicePolicy extends Context.Service<MobileDevicePolicy, MobileDiscovery>()(
  "t3/device/DeviceService/MobileDevicePolicy",
) {}

interface MobileOptions extends MobileDiscovery {
  readonly fragpipeBin?: string | undefined;
  readonly start?: StartFragpipe;
  readonly pollMs?: number;
  readonly runLocalNode?: (
    args: readonly string[],
  ) => Effect.Effect<{ code: number | null; stdout: string }, DeviceToolUnavailableError>;
}

interface MobileBinding {
  readonly session: DeviceSession;
  readonly route: MobileRoute;
  readonly name: string;
  readonly ready: DeviceAgentReadiness;
  readonly lease: MobileLease;
  readonly authority: AbortSignal;
  readonly stop: AbortController;
  readonly signal: AbortSignal;
  readonly claim: symbol;
  readonly drained: PromiseWithResolvers<boolean>;
  readonly pending: Set<Promise<void>>;
  unconfirmedExit?: boolean;
  daemonReleased?: boolean;
  unpin?: Effect.Effect<boolean>;
  readonly validate: Effect.Effect<MobileRoute, DeviceToolUnavailableError>;
  readonly adapter: X86SimAgentAdapter | undefined;
  readonly invalidate: () => void;
}

// A binding outlives the open request. Intentional shutdown stops dispatch but
// keeps the lease and host generation authoritative until power-off finishes.
function bindingLifetime(lease: MobileLease, host?: AbortSignal, revoked?: AbortSignal) {
  const sources = [lease.lost];
  if (host) sources.push(host);
  if (revoked) sources.push(revoked);
  const authority = AbortSignal.any(sources);
  const stop = new AbortController();
  const fault = new AbortController();
  const signal = AbortSignal.any([authority, stop.signal, fault.signal]);
  return { authority, stop, fault, signal };
}

function sessionBackend(binding: MobileBinding): SessionCommandBackend {
  const { adapter, signal, session, invalidate } = binding;
  const check = () => Effect.runPromise(binding.validate, { signal });
  const common = {
    platform: session.platform,
    signal,
    invalidate,
    async validate() {
      await check();
    },
  };
  if (adapter) {
    return {
      ...common,
      screenshot: () => adapter.capture(),
      async execute(argv) {
        const result = await adapter.run(argv);
        const stdout =
          result && "stdout" in result
            ? result.stdout
            : result
              ? JSON.stringify(result) + "\n"
              : "";
        return { code: 0, stdout, stderr: "" };
      },
    };
  }
  const { route, ready, pending } = binding;
  const transport = route.transportId;
  if (session.platform !== "android" || typeof transport !== "number") throw interrupted();
  return {
    ...common,
    pending,
    unconfirmedExit() {
      binding.unconfirmedExit = true;
    },
    ...androidSessionBackend({
      serial: session.deviceId,
      sessionId: binding.name,
      hostId: session.hostId,
      signal,
      leaseHeld: () => !binding.authority.aborted,
      async runAdb(argv, { timeout, maxBuffer, stdin }) {
        signal.throwIfAborted();
        if (argv[0] !== "-s" || argv[1] !== session.deviceId) throw interrupted();
        // A serial can be recycled between validation and dispatch. Address
        // the original transport on the selected host, never the server's adb.
        const result = await Effect.runPromise(
          ready.run("adb", ["-t", String(transport), ...argv.slice(2)], {
            timeoutMs: timeout,
            maxOutputBytes: maxBuffer,
            ...(stdin !== undefined && { stdin }),
          }),
          { signal },
        );
        if (result.code === 255 || /transport id .+not found/i.test(result.stderr)) invalidate();
        signal.throwIfAborted();
        // SSH synthesizes a message when pidof finds no process and writes
        // nothing. Preserve actual adb diagnostics as failures.
        if (
          result.code === 1 &&
          argv[3] === "pidof" &&
          !result.stdout &&
          /^SSH command failed for .+ \(exit 1\)\.$/.test(result.stderr)
        )
          return { stdout: "", stderr: "" };
        if (result.code !== 0) throw result;
        if (Buffer.byteLength(result.stdout) > maxBuffer)
          throw new Error("Android output overflow");
        return result;
      },
    }),
  };
}

const onAbort = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    const abort = () => resume(Effect.void);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });

const interrupted = () =>
  new DeviceOperationError({
    operation: "mobile",
    reason: "request_failed",
    cause: mobileFailure("device_disconnected"),
  });

function whileConnected<A, E>(binding: MobileBinding, operation: Effect.Effect<A, E>) {
  return Effect.suspend(() => {
    if (binding.signal.aborted) return Effect.fail(interrupted());
    const done = Promise.withResolvers<void>();
    binding.pending.add(done.promise);
    return operation.pipe(
      Effect.raceFirst(
        onAbort(binding.signal).pipe(Effect.andThen(() => Effect.fail(interrupted()))),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          binding.pending.delete(done.promise);
          done.resolve();
        }),
      ),
    );
  });
}

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly testHost: (
      config: SshDeviceHostConfig,
    ) => Effect.Effect<DeviceHostSummary, DeviceError>;
    /** Who a Simlock agent token is; without a gateway or token, this machine's agent-device's. */
    readonly simlockIdentity: (
      input: DeviceSimlockIdentityInput,
    ) => Effect.Effect<DeviceSimlockIdentity, DeviceSimlockIdentityError>;
    /**
     * The agent-device flags that reach the device: its config and session,
     * and the id agent-device selects it by, which can differ from its id here.
     */
    readonly agentTarget: (input: {
      threadId: ThreadId;
      hostId: DeviceHostId;
      deviceId: DeviceId;
    }) => Effect.Effect<
      {
        readonly agentDeviceId: string | null;
        readonly session: string;
        readonly args: ReadonlyArray<string>;
        readonly installDirectory?: string | undefined;
      },
      DeviceError
    >;
    /**
     * The command agents run for one agent-device session; it is removed when the session ends.
     * None when the session closed before it could be bound.
     */
    readonly agentLauncher: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
      readonly targetArgs: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<string>, DeviceError>;
    readonly state: Effect.Effect<DeviceServiceState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<DeviceServiceState>, never, Scope.Scope>;
    readonly configure: (
      input: DeviceConfigureInput,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly list: Effect.Effect<DeviceServiceState, DeviceError>;
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly inspect: Effect.Effect<DeviceServiceState>;
    readonly retryHost: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly open: (
      input: DeviceOpenInput,
      context?: DeviceHost.DeviceOpenContext,
    ) => Effect.Effect<DeviceSession, DeviceError>;
    readonly openSelected: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly platform?: DevicePlatform | undefined;
      readonly selection: DeviceSelection;
      readonly workspaceRoot: string | undefined;
    }) => Effect.Effect<
      Omit<DeviceToolOpenResult, "quickStart">,
      DeviceError | DeviceToolUnavailableError
    >;
    readonly checkDisconnect: (
      threadId: ThreadId,
      hostId?: DeviceHostId,
      deviceId?: DeviceId,
    ) => Effect.Effect<void, DeviceToolUnavailableError>;
    readonly close: (input: DeviceCloseInput) => Effect.Effect<void, DeviceError>;
    readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
    readonly detail: (
      input: DeviceDetailInput & { readonly threadId?: ThreadId },
    ) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly action: (
      input: DeviceActionInput & { readonly threadId?: ThreadId },
    ) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly screenshot: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
      readonly threadId?: ThreadId | undefined;
    }) => Effect.Effect<DeviceScreenshot, DeviceError>;
    /**
     * The device an id names in the last listing. Ids are unique per host, not across hosts (an
     * Android AVD name can exist on two), so a hostId decides, and without one the id has to be
     * on a single host.
     */
    readonly locateDevice: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSummary>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    /** As `locateDevice`, among the devices a thread has open. */
    readonly locateSession: (input: {
      readonly threadId: ThreadId;
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSession>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    readonly readiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness, DeviceError>;
    readonly readinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceReadiness | null, DeviceError>;
    readonly agentReadinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceAgentReadiness | null, DeviceError>;
    readonly currentReadiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness | null>;
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Other threads' sessions on a device that were handed their own agent-device session, so
     * they may hold the daemon's claim on it. A session the host leases to every thread never is.
     */
    readonly agentClaims: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Retires `claim` only if it is still live and `idle` holds when checked under the lifecycle
     * lock. Returns whether it did. Run starts do not take this lock.
     */
    readonly releaseIdleClaim: (
      claim: DeviceSession,
      idle: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean, DeviceError>;
  }
>()("t3/device/DeviceService") {}

interface ServiceState {
  readonly state: DeviceServiceState;
}

export interface AgentDeviceLaunchers {
  readonly bind: (input: {
    readonly session: string;
    readonly targetArgs: ReadonlyArray<string>;
    /** backend.signal aborts before retirement; drain pending commands on abort. */
    readonly backend?: NonNullable<Parameters<typeof bindAgentDeviceLauncher>[0]["backend"]>;
  }) => Effect.Effect<string, DeviceError>;
  /** Removes every launcher whose session is not in `live`. */
  readonly prune: (live: ReadonlySet<string>) => Effect.Effect<void>;
  /** Ends the agent-device session behind a launcher, which releases its claim on the device. */
  readonly release?: (launcher: string) => Effect.Effect<void | boolean>;
}

export const makeWithHosts = Effect.fn("DeviceService.makeWithHosts")(function* (
  hosts: ReadonlyMap<DeviceHostId, DeviceHost.DeviceHost["Service"]>,
  testHost: DeviceService["Service"]["testHost"] = (host) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "SSH probing is unavailable in this device service.",
      }),
    ),
  configureAgent: (
    hostId: DeviceHostId,
    endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
    deviceId?: DeviceId,
  ) => Effect.Effect<string, DeviceError> = (hostId) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId,
        reason: "Agent configuration is unavailable in this device service.",
      }),
    ),
  installTool?: (tool: "hub" | "agent") => Effect.Effect<unknown, DeviceError>,
  launchers?: AgentDeviceLaunchers,
  mobile: MobileOptions = {},
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const lifecycleLock = yield* Semaphore.make(1);
  const serviceScope = yield* Effect.scope;
  const fragpipe = makeFragpipe(mobile.fragpipeBin ?? "", mobile.start);
  const bound = new Map<DeviceSession, MobileBinding>();
  // Preserve target order across unexpected losses until the next open. An
  // unqualified screenshot must neither fall back nor lose a newer live target.
  const targetsBeforeLoss = new Map<ThreadId, readonly DeviceSession[]>();
  const legacyResources = new WeakMap<DeviceSession, string>();
  const ended = new WeakSet<DeviceSession>();
  const recordOpen = (session: DeviceSession) => {
    const previous = targetsBeforeLoss.get(session.threadId);
    if (!previous) return;
    // Reopening a target supersedes only that target's failure evidence.
    const retained = previous.filter(
      (s) => s.hostId !== session.hostId || s.deviceId !== session.deviceId,
    );
    if (retained.some((s) => ended.has(s)))
      targetsBeforeLoss.set(session.threadId, [...retained, session]);
    else targetsBeforeLoss.delete(session.threadId);
  };
  const pendingOpens = new Map<
    symbol,
    {
      hostId: string;
      ids: Set<string>;
      resourceId?: string | undefined;
      exclusive: boolean;
    }
  >();
  const bindingFor = (hostId: string, id: string) =>
    [...bound.values()].find(({ session }) => session.hostId === hostId && session.deviceId === id);
  const readDeviceSettings = settings.getSettings.pipe(
    Effect.map((value) => ({
      enabled: value.enableDeviceSupport,
      agentAccessEnabled: value.enableAgentDeviceAccess,
      onboardingCompleted: value.deviceOnboardingCompleted,
    })),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "settings", reason: "settings_failed", cause }),
    ),
  );
  const initialSettings = yield* readDeviceSettings;
  const share = Array.from(hosts.values()).find(isShare);
  const shareState = share ? yield* share.listAdvertisedStates : undefined;

  const statePubSub = yield* PubSub.unbounded<DeviceServiceState>();
  const initialHosts = yield* Effect.forEach(hosts.values(), (host) => host.summary);
  let publishedHosts = new Map(hosts);
  const stateRef = yield* SynchronizedRef.make<ServiceState>({
    state: {
      supportsHostRetry: true,
      supportsToolUpdate: installTool !== undefined,
      supportsToolInspection: true,
      supportsSimlockHosts: true,
      hosts: initialHosts,
      ...(shareState ? { androidShares: shareState } : {}),
      hostStatus: initialSettings.enabled ? "idle" : "disabled",
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: initialSettings.onboardingCompleted,
      agentAccessEnabled: initialSettings.agentAccessEnabled,
      hubBasePath: DEVICE_HUB_ROUTE_PREFIX,
      revision: 0,
    },
  });
  yield* ServerActivity.register(
    SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state.sessions.length > 0)),
  );

  const launcherLock = yield* Semaphore.make(1);
  /** Launchers bound since startup, by agent-device session. */
  const boundLaunchers = new Map<string, string>();
  /** Launchers on a session the host leases to every thread; the host ends it, not a retiring thread. */
  const hostSessionLaunchers = new Set<string>();
  // Binding and pruning read sessions under the lock, so neither acts on a session list the other has outdated.
  // A retired session's agent-device session ends before its launcher goes, and a reopen of the same
  // device waits for the lock, so the close cannot end the reopened session.
  const pruneLaunchers = launcherLock.withPermit(
    Effect.gen(function* () {
      if (!launchers) return;
      const { state } = yield* SynchronizedRef.get(stateRef);
      const live = new Set(
        yield* Effect.forEach(state.sessions, (session) =>
          bound.has(session)
            ? Effect.succeed(bound.get(session)!.name)
            : agentDeviceSession(session.threadId, session.hostId, session.deviceId),
        ).pipe(Effect.provideService(Digest.Digest, digest)),
      );
      // Another retirement may be waiting for its last stock child to exit.
      for (const binding of bound.values())
        if (binding.daemonReleased === undefined) live.add(binding.name);
      const retired = [...boundLaunchers].filter(([session]) => !live.has(session));
      for (const [session] of retired) boundLaunchers.delete(session);
      const ending = retired.filter(([session]) => !hostSessionLaunchers.delete(session));
      const release = launchers.release;
      if (release)
        yield* Effect.forEach(ending, ([, launcher]) => release(launcher), {
          concurrency: "unbounded",
          discard: true,
        });
      yield* launchers.prune(live);
    }),
  );

  const releaseLaunchers = (sessions: ReadonlyArray<DeviceSession>) =>
    launcherLock.withPermit(
      Effect.forEach(
        sessions,
        (session) =>
          Effect.gen(function* () {
            if (bound.has(session)) return;
            const name = yield* agentDeviceSession(
              session.threadId,
              session.hostId,
              session.deviceId,
            ).pipe(Effect.provideService(Digest.Digest, digest));
            const launcher = boundLaunchers.get(name);
            if (!launcher || hostSessionLaunchers.has(name) || !launchers?.release) return;
            yield* launchers.release(launcher);
            boundLaunchers.delete(name);
          }),
        { discard: true },
      ),
    );

  const drainMobile = Effect.fn("DeviceService.drainMobile")(function* (binding: MobileBinding) {
    const { adapter, ready, session, name } = binding;
    if (adapter) yield* Effect.promise(() => adapter.disconnect());
    yield* Effect.promise(() => Promise.all(binding.pending));
    yield* launcherLock.withPermit(
      Effect.gen(function* () {
        if (binding.daemonReleased !== undefined) return;
        const launcher = boundLaunchers.get(name);
        const shared = hostSessionLaunchers.delete(name);
        let released = shared || !launcher;
        if (!released && ready.releaseAgentSession)
          released = yield* Effect.isSuccess(ready.releaseAgentSession(name, session.deviceId));
        if (!released && launcher && launchers?.release)
          released = (yield* launchers.release(launcher)) !== false;
        binding.daemonReleased = released;
        boundLaunchers.delete(name);
      }),
    );
  });

  // Uninterruptible so a committed retirement always prunes, even if its caller is cancelled.
  const publish = (
    update: (state: DeviceServiceState) => DeviceServiceState,
    intentional = false,
  ) =>
    SynchronizedRef.modifyEffect(stateRef, ({ state }) => {
      const next = { ...update(state), revision: state.revision + 1 };
      const retired = state.sessions.filter((session) => !next.sessions.includes(session));
      const mobileRetired = retired.flatMap((session) => {
        const binding = bound.get(session);
        const { threadId } = session;
        const targets = targetsBeforeLoss.get(threadId);
        if (intentional || !binding) {
          if (targets)
            targetsBeforeLoss.set(
              threadId,
              targets.filter((s) => s !== session),
            );
        } else if (!targets) {
          targetsBeforeLoss.set(
            threadId,
            state.sessions.filter((s) => s.threadId === threadId),
          );
        }
        if (!binding) return [];
        ended.add(session);
        binding.stop.abort(mobileFailure("device_disconnected").mobile);
        return [binding];
      });
      return PubSub.publish(statePubSub, next).pipe(
        Effect.as([{ next, retired, mobileRetired }, { state: next }] as const),
      );
    }).pipe(
      Effect.tap(({ retired, mobileRetired }) =>
        Effect.gen(function* () {
          if (!retired.length) return;
          yield* Effect.gen(function* () {
            for (const binding of mobileRetired) yield* drainMobile(binding);
            yield* pruneLaunchers;
          }).pipe(
            Effect.ensuring(
              Effect.forEach(
                mobileRetired,
                (binding) =>
                  Effect.gen(function* () {
                    const unpinned = binding.unpin ? yield* binding.unpin : true;
                    const leaseReleased = yield* Effect.promise(() =>
                      binding.lease.release().then(
                        () => true,
                        () => false,
                      ),
                    );
                    const released =
                      leaseReleased &&
                      unpinned &&
                      binding.daemonReleased === true &&
                      !binding.unconfirmedExit;
                    if (!released) {
                      const { threadId } = binding.session;
                      const previous = targetsBeforeLoss.get(threadId) ?? [];
                      if (!previous.includes(binding.session))
                        targetsBeforeLoss.set(threadId, [...previous, binding.session]);
                    }
                    pendingOpens.delete(binding.claim);
                    bound.delete(binding.session);
                    binding.drained.resolve(released);
                  }),
                { discard: true },
              ),
            ),
          );
        }),
      ),
      Effect.map(({ next }) => next),
      Effect.uninterruptible,
    );

  // Read the latest generation inside the state update: delayed notifications and
  // listings must not restore a retired session or remove its successor.
  const publishShare = (host: AndroidShare.Service) =>
    publish((state) => {
      const view = host.view();
      const deviceId = view.reservation
        ? AndroidShare.handle({
            reservationId: view.reservation.reservationId,
            deviceId: view.deviceId,
          })
        : view.deviceId;
      const devices = state.devices.filter((device) => device.hostId !== host.id);
      if (state.hostStatus !== "disabled" && view.policy.enabled) {
        devices.push({
          hostId: host.id,
          id: deviceId,
          name: host.label,
          platform: "android",
          version: "Android",
          physical: true,
          booted: view.activeSessionExpiresAt !== null,
        });
      }
      return {
        ...state,
        androidShares: [view],
        devices,
        hostStatuses: {
          ...state.hostStatuses,
          [host.id]: {
            status:
              !view.policy.enabled || state.hostStatus === "disabled"
                ? "disabled"
                : view.activeSessionExpiresAt
                  ? "ready"
                  : "idle",
            detail: encodeShare(view),
          },
        },
        sessions: state.sessions.filter(
          (session) =>
            session.hostId !== host.id ||
            (session.deviceId === deviceId && session.threadId === view.owner?.threadId),
        ),
      };
    });
  if (share) {
    yield* share.subscribeAdvertisedStates.pipe(
      Stream.runForEach(() => publishShare(share)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* publishShare(share);
  }
  yield* Effect.addFinalizer(() => publish((state) => ({ ...state, sessions: [] }), true));

  const resolveHost = Effect.fn("DeviceService.resolveHost")(function* (
    hostId: DeviceHostId | undefined,
  ) {
    const id = hostId ?? LOCAL_DEVICE_HOST_ID;
    const host = hosts.get(id);
    if (!host) {
      return yield* new DeviceHostUnavailableError({ hostId: id, reason: "Unknown host." });
    }
    return host;
  });

  // Readiness phases replace the shown detail; this restores an incomplete listing's cause once ready.
  const discoveryDetails = new Map<DeviceHostId, string>();

  const setHostStatus = (
    hostId: DeviceHostId,
    status: DeviceServiceState["hostStatuses"][string],
  ) =>
    Effect.suspend(() =>
      !hosts.has(hostId) || hostId === share?.id
        ? SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state))
        : publish((state) => {
            const previous = state.hostStatuses[hostId];
            const detail =
              status.detail ??
              (status.status === "ready" &&
              (previous?.incompletePlatforms || previous?.androidDiscoveryIncomplete)
                ? discoveryDetails.get(hostId)
                : undefined);
            return {
              ...state,
              ...(hostId === LOCAL_DEVICE_HOST_ID
                ? { hostStatus: status.status, hostStatusDetail: detail }
                : {}),
              hostStatuses: {
                ...state.hostStatuses,
                [hostId]: {
                  ...(previous?.androidDiscoveryIncomplete
                    ? { androidDiscoveryIncomplete: true }
                    : {}),
                  ...(previous?.incompletePlatforms
                    ? { incompletePlatforms: previous.incompletePlatforms }
                    : {}),
                  ...status,
                  ...(detail ? { detail } : {}),
                },
              },
            };
          }),
    );

  const readiness: DeviceService["Service"]["readiness"] = Effect.fn("DeviceService.readiness")(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      if (!(yield* readDeviceSettings).enabled) {
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason:
            "Device support is off. Enable it in the Device panel before installing or starting device tools.",
        });
      }
      const ready = yield* host
        .ensureReady((status, detail) =>
          setHostStatus(host.id, { status, detail }).pipe(Effect.asVoid),
        )
        .pipe(
          Effect.tapError((error) =>
            setHostStatus(host.id, {
              status: "failed",
              detail:
                (error._tag === "DeviceHostError" && actionableHostFailure(error)) || error.message,
            }),
          ),
          Effect.mapError(
            (error) =>
              new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason:
                  error._tag === "NodeRuntimeUnavailableError"
                    ? nodeRuntimeUnavailableMessage("Local device support")
                    : (actionableHostFailure(error) ??
                      `Device support failed during ${error.step}.`),
                cause: error,
              }),
          ),
        );
      if (hosts.get(host.id) !== host)
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason: "Host configuration changed. Retry the operation.",
        });
      const { state } = yield* SynchronizedRef.get(stateRef);
      if (state.hostStatuses[host.id]?.status !== "ready") {
        yield* setHostStatus(host.id, { status: "ready" });
      }
      return { hostId: host.id, ...ready };
    },
    lifecycleLock.withPermit,
  );

  const readinessIfSupported: DeviceService["Service"]["readinessIfSupported"] = Effect.fn(
    "DeviceService.readinessIfSupported",
  )(function* (hostId) {
    if (!(yield* readDeviceSettings).enabled) return null;
    const host = yield* resolveHost(hostId);
    const summary = yield* host.summary;
    if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
      return null;
    return yield* readiness(host.id);
  });

  const agentReadinessIfSupported: DeviceService["Service"]["agentReadinessIfSupported"] =
    Effect.fn("DeviceService.agentReadinessIfSupported")(function* (hostId) {
      const deviceSettings = yield* readDeviceSettings;
      if (!deviceSettings.enabled || !deviceSettings.agentAccessEnabled) return null;
      const host = yield* resolveHost(hostId);
      const summary = yield* host.summary;
      if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
        return null;
      const ready = yield* host
        .ensureAgentReady((phase, detail) =>
          setHostStatus(host.id, { status: phase, detail }).pipe(Effect.asVoid),
        )
        .pipe(
          Effect.tapError((error) =>
            setHostStatus(host.id, {
              status: "failed",
              detail:
                (error._tag === "DeviceHostError" && actionableHostFailure(error)) || error.message,
            }),
          ),
          Effect.mapError(
            (error) =>
              new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason:
                  error._tag === "NodeRuntimeUnavailableError"
                    ? nodeRuntimeUnavailableMessage("Local device support")
                    : error._tag === "DeviceHostTimeoutError"
                      ? `Agent tools did not start within ${error.timeoutMs} ms.`
                      : error._tag === "AgentDeviceStartError"
                        ? error.message
                        : (actionableHostFailure(error) ??
                          `Device support failed during ${error.step}.`),
                cause: error,
              }),
          ),
        );
      const hostSummaries = yield* Effect.forEach(hosts.values(), (candidate) => candidate.summary);
      yield* publish((state) => ({ ...state, hosts: hostSummaries }));
      yield* setHostStatus(host.id, { status: "ready" });
      return { hostId: host.id, ...ready };
    }, lifecycleLock.withPermit);

  const currentReadiness: DeviceService["Service"]["currentReadiness"] = (hostId) =>
    resolveHost(hostId).pipe(
      Effect.flatMap((host) =>
        host.current.pipe(
          Effect.map((ready) =>
            ready
              ? {
                  hostId: host.id,
                  ...ready,
                  ...(isShare(host) ? { androidShare: { use: host.use } } : {}),
                }
              : null,
          ),
        ),
      ),
      Effect.orElseSucceed(() => null),
    );

  const fetchDevices = Effect.fn("DeviceService.fetchDevices")(function* (ready: DeviceReadiness) {
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } =
      yield* ready.devices.list;
    return {
      devices: devices.map((device): DeviceSummary => ({ ...device, hostId: ready.hostId })),
      detail,
      androidDiscoveryIncomplete,
      incompletePlatforms: incompletePlatforms ?? [],
    };
  });

  const refresh = Effect.fn("DeviceService.refresh")(function* (ready: DeviceReadiness) {
    const host = hosts.get(ready.hostId);
    if (host && isShare(host)) {
      yield* host.listAdvertisedStates;
      return yield* publishShare(host);
    }
    // A session opened while the listing ran is on a device the listing could
    // not have seen yet; only sessions from before it can be pruned by it.
    const sessionKey = (session: DeviceSession) =>
      `${session.hostId}\u0000${session.deviceId}\u0000${session.threadId}\u0000${session.openedAt}`;
    const before = new Set((yield* SynchronizedRef.get(stateRef)).state.sessions.map(sessionKey));
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } =
      yield* fetchDevices(ready);
    const hostSummaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled || !host || hosts.get(ready.hostId) !== host)
          return (yield* SynchronizedRef.get(stateRef)).state;
        if (detail && (incompletePlatforms.length > 0 || androidDiscoveryIncomplete))
          discoveryDetails.set(ready.hostId, detail);
        else discoveryDetails.delete(ready.hostId);
        return yield* publish((state) => ({
          ...state,
          hosts: hostSummaries,
          ...(ready.hostId === LOCAL_DEVICE_HOST_ID ? { hostStatusDetail: detail } : {}),
          devices: [
            ...state.devices.filter(
              (device) =>
                device.hostId !== ready.hostId || incompletePlatforms.includes(device.platform),
            ),
            ...devices.filter((device) => !incompletePlatforms.includes(device.platform)),
          ],
          // A host that ends devices itself (Expo stops sessions at their limits)
          // leaves sessions on devices it no longer lists with nothing to stream.
          // Other hosts can miss a device for one listing, so theirs stay.
          sessions: ready.devices.endsDevices
            ? state.sessions.filter(
                (session) =>
                  session.hostId !== ready.hostId ||
                  !before.has(sessionKey(session)) ||
                  devices.some((device) => device.id === session.deviceId),
              )
            : state.sessions,
          hostStatuses: {
            ...state.hostStatuses,
            [ready.hostId]: {
              status: "ready",
              ...(detail ? { detail } : {}),
              ...(androidDiscoveryIncomplete ? { androidDiscoveryIncomplete } : {}),
              ...(incompletePlatforms.length > 0 ? { incompletePlatforms } : {}),
            },
          },
        }));
      }),
    );
  });

  const list: DeviceService["Service"]["list"] = Effect.gen(function* () {
    if (!(yield* readDeviceSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
    yield* Effect.forEach(
      hosts.values(),
      (host) =>
        Effect.gen(function* () {
          if (isShare(host)) {
            yield* host.listAdvertisedStates;
            yield* publishShare(host);
            return;
          }
          const ready = yield* readinessIfSupported(host.id);
          if (ready) yield* refresh(ready);
        }).pipe(
          Effect.catch((error) =>
            setHostStatus(host.id, {
              status: "failed",
              detail: error._tag === "DeviceHostUnavailableError" ? error.reason : error.message,
            }),
          ),
        ),
      { concurrency: 4 },
    );
    return (yield* SynchronizedRef.get(stateRef)).state;
  }).pipe(Effect.withSpan("DeviceService.list"));

  const inspect = Effect.gen(function* () {
    yield* Effect.forEach(
      hosts.values(),
      (host) =>
        Effect.gen(function* () {
          const result = yield* (host.inspect ?? host.summary).pipe(Effect.result);
          if (hosts.get(host.id) !== host) return;
          if (result._tag === "Failure") {
            yield* publish((state) => ({
              ...state,
              hosts: state.hosts.map((value) =>
                value.id === host.id
                  ? {
                      ...value,
                      toolInspectionError:
                        "Cannot check versions. Reconnect the host and check again. Installed tools have not been changed.",
                    }
                  : value,
              ),
            }));
            return;
          }
          yield* publish((state) => ({
            ...state,
            hosts: state.hosts.map((value) => (value.id === host.id ? result.success : value)),
          }));
        }),
      { concurrency: 4 },
    );
    return (yield* SynchronizedRef.get(stateRef)).state;
  });

  const retryHost: DeviceService["Service"]["retryHost"] = Effect.fn("DeviceService.retryHost")(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      if (!(yield* readDeviceSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
      if (host.resetForRetry) yield* lifecycleLock.withPermit(host.resetForRetry);
      yield* Effect.gen(function* () {
        const ready =
          (yield* agentReadinessIfSupported(hostId)) ?? (yield* readinessIfSupported(hostId));
        if (ready) yield* refresh(ready);
      }).pipe(
        Effect.catch((error) =>
          setHostStatus(hostId, {
            status: "failed",
            detail: error._tag === "DeviceHostUnavailableError" ? error.reason : error.message,
          }),
        ),
      );
      return (yield* SynchronizedRef.get(stateRef)).state;
    },
  );

  const configure: DeviceService["Service"]["configure"] = Effect.fn("DeviceService.configure")(
    function* (input) {
      const currentSettings = yield* readDeviceSettings;
      const nextEnabled = input.enabled ?? currentSettings.enabled;
      const nextAgentAccess = input.agentAccessEnabled ?? currentSettings.agentAccessEnabled;
      yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          yield* settings
            .updateSettings({
              ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
              ...(input.agentAccessEnabled === undefined
                ? {}
                : { enableAgentDeviceAccess: input.agentAccessEnabled }),
              ...(input.onboardingCompleted === undefined
                ? {}
                : { deviceOnboardingCompleted: input.onboardingCompleted }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new DeviceOperationError({
                    operation: "configure",
                    reason: "settings_failed",
                    cause,
                  }),
              ),
            );
          if (!nextEnabled) {
            yield* Effect.forEach(hosts.values(), (host) => host.stop, { discard: true });
          } else if (input.agentAccessEnabled === false) {
            yield* Effect.forEach(hosts.values(), (host) => host.stopAgent, { discard: true });
          }
          yield* publish((state) => ({
            ...state,
            hostStatus: nextEnabled ? "idle" : "disabled",
            hostStatusDetail: undefined,
            hostStatuses: {},
            devices: nextEnabled ? state.devices : [],
            sessions: !nextEnabled
              ? []
              : nextAgentAccess
                ? state.sessions
                : state.sessions.filter((session) => !bound.has(session)),
            bootingDevices: nextEnabled ? state.bootingDevices : [],
            agentAccessEnabled: nextAgentAccess,
            onboardingCompleted: input.onboardingCompleted ?? state.onboardingCompleted,
          }));
        }),
      );
      if (nextEnabled && nextAgentAccess && input.agentAccessEnabled === true) {
        yield* agentReadinessIfSupported();
      }
      return yield* list;
    },
  );

  const findDevice = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
  ): DeviceSummary | undefined =>
    state.devices.find((device) => device.hostId === hostId && device.id === deviceId);

  const ensurePlatform = Effect.fn("DeviceService.ensurePlatform")(function* (
    host: DeviceHost.DeviceHost["Service"],
    platform: DevicePlatform,
  ) {
    const availability = yield* host.platformAvailability(platform);
    if (!availability.available) {
      return yield* new DevicePlatformUnavailableError({
        hostId: host.id,
        platform,
        reason: availability.reason ?? "Platform toolchain missing.",
      });
    }
    return availability;
  });

  const pendingShareOpens = new Map<DeviceOpenInput, Deferred.Deferred<void>>();

  const startDevice = Effect.fn("DeviceService.startDevice")(function* (
    host: DeviceHost.DeviceHost["Service"],
    ready: DeviceReadiness,
    device: DeviceSummary,
    input: DeviceOpenInput,
    context?: DeviceHost.DeviceOpenContext,
    timeoutSeconds?: number,
  ) {
    // Hosts that route their own streams never encode emulator video with serve-emu's ffmpeg.
    if (device.platform === "android" && !device.physical && !ready.upstream) {
      // Resolve the override on the device host the way its hub does.
      const encoders = yield* ready.run(ready.nodePath, [
        "-e",
        `const { spawnSync } = require("node:child_process");
  const result = spawnSync(process.env.SERVE_EMU_FFMPEG?.trim() || "ffmpeg", ["-hide_banner", "-encoders"], {
    stdio: "inherit", timeout: 10000, killSignal: "SIGKILL",
  });
  process.exitCode = result.error ? 1 : (result.status ?? 1);`,
      ]);
      if (encoders.code !== 0) {
        return yield* new DevicePlatformUnavailableError({
          hostId: host.id,
          platform: "android",
          reason:
            "Android emulator video needs working ffmpeg with the libx264 encoder. Install it on the device host's PATH or set SERVE_EMU_FFMPEG there, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
        });
      }
      if (!/^\s*V\S*[ \t]+libx264(?:[ \t]|$)/m.test(`${encoders.stdout}\n${encoders.stderr}`)) {
        return yield* new DevicePlatformUnavailableError({
          hostId: host.id,
          platform: "android",
          reason:
            "Android emulator video needs the libx264 encoder. Install an ffmpeg build that includes libx264 on the device host, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
        });
      }
    }
    if (!device.booted && input.boot !== false) {
      const booting = { ...device, threadId: input.threadId };
      yield* publish((current) => ({
        ...current,
        bootingDevices: [
          ...(current.bootingDevices ?? []).filter(
            (entry) => entry.hostId !== booting.hostId || entry.id !== booting.id,
          ),
          booting,
        ],
      }));
      const boot = ready.devices.boot(device, context);
      return yield* (
        timeoutSeconds === undefined
          ? boot
          : boot.pipe(
              Effect.timeoutOrElse({
                duration: timeoutSeconds * 1000,
                orElse: () =>
                  Effect.fail(
                    new DeviceOperationError({
                      operation: "boot",
                      reason: "request_failed",
                      cause: "timeout",
                    }),
                  ),
              }),
            )
      ).pipe(
        Effect.ensuring(
          publish((current) => ({
            ...current,
            bootingDevices: (current.bootingDevices ?? []).filter(
              (entry) => entry.hostId !== booting.hostId || entry.id !== booting.id,
            ),
          })),
        ),
      );
    }
    if (device.booted) yield* ready.devices.attach(device);
    return device.id;
  });

  const busy = () =>
    new DeviceOperationError({
      operation: "mobile",
      reason: "hub_rejected",
      cause: mobileFailure("device_busy"),
    });

  const openExplicit = Effect.fn("DeviceService.open")(function* (
    claim: symbol,
    input: DeviceOpenInput,
    context?: DeviceHost.DeviceOpenContext,
  ) {
    const host = yield* resolveHost(input.hostId);
    yield* ensurePlatform(host, input.platform);
      if (isShare(host)) {
        const cancel = Deferred.makeUnsafe<void>();
        const pending = { ...input, hostId: host.id };
        pendingShareOpens.set(pending, cancel);
        const opening = Effect.gen(function* () {
          const consent = yield* readDeviceSettings;
          if (!consent.enabled || !consent.agentAccessEnabled)
            return yield* new DeviceHostUnavailableError({
              hostId: host.id,
              reason: "Phone sharing is disabled.",
            });
          const reservation = yield* host.open(input, context?.workspaceRoot);
          const session: DeviceSession = {
            threadId: input.threadId,
            hostId: host.id,
            deviceId: AndroidShare.handle(reservation),
            platform: "android",
            openedAt: reservation.claimedAt,
          };
          return yield* host
            .use(session, (binding) =>
              lifecycleLock.withPermit(
                Effect.gen(function* () {
                  const settings = yield* readDeviceSettings;
                  if (
                    !settings.enabled ||
                    !settings.agentAccessEnabled ||
                    hosts.get(host.id) !== host ||
                    !binding.valid() ||
                    (yield* Deferred.isDone(cancel))
                  )
                    return yield* new DeviceHostUnavailableError({
                      hostId: host.id,
                      reason: "Phone sharing ended while opening.",
                    });
                  yield* publishShare(host);
                  yield* publish((state) =>
                    binding.valid()
                      ? {
                          ...state,
                          sessions: [
                            ...state.sessions.filter((s) => s.hostId !== host.id),
                            session,
                          ],
                        }
                      : state,
                  );
                  return session;
                }),
              ),
            )
            .pipe(Effect.onError(() => host.release(session).pipe(Effect.ignore)));
        });
        return yield* Effect.raceFirst(
          opening,
          Deferred.await(cancel).pipe(
            Effect.andThen(
              Effect.fail(
                new DeviceHostUnavailableError({
                  hostId: host.id,
                  reason: "Phone opening cancelled.",
                }),
              ),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              pendingShareOpens.delete(pending);
            }),
          ),
        );
      }
    const ready = yield* readiness(host.id);
    let state = yield* refresh(ready);
    let device = findDevice(state, host.id, input.deviceId);
    if (!device) {
      return yield* new DeviceNotFoundError({ hostId: host.id, deviceId: input.deviceId });
    }
    const ids = new Set([device.id]);
    let resourceId: string | undefined;
    if (!device.physical && device.platform === "android") ids.add(device.name);
    if (
      device.platform === "android" &&
      !ready.devices.endsDevices &&
      (!device.booted ||
        (!device.physical && mobile.fragpipeBin) ||
        workerSerial("nomad", device.id) ||
        mobile.workerAvds ||
        (device.physical && mobile.shares))
    ) {
      const owner = yield* mobileHostId(host.id, ready.run).pipe(Effect.mapError(() => busy()));
      if (workerSerial(owner, device.id) || mobile.workerAvds?.get(owner)?.has(device.name))
        return yield* busy();
      if (!device.booted && !device.physical && input.boot !== false)
        yield* checkEmulatorBoot(owner, device.id);
      if (!device.physical && mobile.fragpipeBin) {
        // A running hub label need not be the AVD name, and two settings
        // entries can route to the same host. Use the same key as selection.
        const avd = device.booted ? yield* runningAvdName(ready.run, device.id) : device.name;
        if (!avd || mobile.workerAvds?.get(owner)?.has(avd)) return yield* busy();
        resourceId = avdResourceId(owner, avd);
        ids.add(avd);
      }
      if (device.physical && mobile.shares) {
        const current = yield* discoverMobile(ready, owner, "android", mobile);
        const row = reconcileMobileRoutes(current.routes, mobile).find(
          (row) => row.id === input.deviceId,
        );
        if (!row || row.busy || row.blockers.length) return yield* busy();
        resourceId = row.resourceId;
        for (const route of current.routes)
          if (route.row.resourceId === row.resourceId) ids.add(route.row.id);
      }
    }
    for (const pending of pendingOpens.values())
      if (
        pending.exclusive &&
        ((resourceId && resourceId === pending.resourceId) ||
          (pending.hostId === host.id && !pending.ids.isDisjointFrom(ids)))
      )
        return yield* busy();
    pendingOpens.set(claim, { hostId: host.id, ids, resourceId, exclusive: false });
    const bootedId = yield* startDevice(host, ready, device, input, context);
    if (!device.booted && input.boot !== false) {
      ids.add(bootedId);
      state = yield* refresh(ready);
      // Retained entries predate the boot, so only a complete listing confirms the booted device.
      device = state.hostStatuses[host.id]?.incompletePlatforms?.includes(device.platform)
        ? undefined
        : (findDevice(state, host.id, bootedId) ?? findDevice(state, host.id, device.id));
      if (!device) {
        return yield* new DeviceNotFoundError({ hostId: host.id, deviceId: bootedId });
      }
      if (bindingFor(host.id, device.id)) return yield* busy();
    }
    if (hosts.get(host.id) !== host)
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "Host configuration changed. Retry the operation.",
      });
    const openedAt = DateTime.formatIso(yield* DateTime.now);
    const session: DeviceSession = {
      threadId: input.threadId,
      hostId: host.id,
      deviceId: device.id,
      platform: device.platform,
      openedAt,
    };
    yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason: "Device support was turned off while the device was opening.",
          });
        if (resourceId) legacyResources.set(session, resourceId);
        yield* publish((current) => ({
          ...current,
          sessions: [
            ...current.sessions.filter(
              (existing) =>
                !(
                  existing.threadId === session.threadId &&
                  existing.hostId === session.hostId &&
                  existing.deviceId === session.deviceId
                ),
            ),
            session,
          ],
        }));
      }),
    );
    recordOpen(session);
    return session;
  });

  const open: DeviceService["Service"]["open"] = (input, context) =>
    Effect.suspend(() => {
      const claim = Symbol();
      return openExplicit(claim, input, context).pipe(
        Effect.ensuring(Effect.sync(() => pendingOpens.delete(claim))),
      );
    });

  const nextRevision = Effect.fn("DeviceService.nextRevision")(function* (
    ready: DeviceAgentReadiness,
    local: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const args = ["--experimental-sqlite", "-e", allocateRevision, String(Math.max(1, now))];
    // x86Sim is local but deliberately does not expose a host command runner.
    const result =
      local && mobile.runLocalNode
        ? yield* mobile.runLocalNode(args)
        : yield* ready.run(ready.nodePath, args, { timeoutMs: 5000 });
    const revision = Number(result.stdout.trim());
    if (result.code !== 0 || !Number.isSafeInteger(revision) || revision <= 0)
      return yield* mobileFailure("unavailable");
    return revision;
  });

  // Keep the observed route version separate from the host-wide wire counter.
  // A change and reversal during acquisition must still invalidate the lease.
  const versions = new Map<string, { fingerprint: string }>();
  const snapshot = Effect.fn("DeviceService.mobileInventory")(function* (
    ready: DeviceAgentReadiness,
    hostId: string,
    platform: DevicePlatform,
    profilesAvailable: boolean,
  ) {
    const { routes, complete: discovered } = yield* discoverMobile(ready, hostId, platform, mobile);
    // Discovery only runs avdmanager for stopped AVDs. An empty list cannot
    // establish completeness if the SSH probe couldn't find it in the first place.
    const complete = discovered && profilesAvailable;
    const { state } = yield* SynchronizedRef.get(stateRef);
    const occupied = new Set<string>();
    for (const { row } of routes) {
      if (
        state.sessions.some(
          (s) =>
            legacyResources.get(s) === row.resourceId ||
            (s.hostId === ready.hostId && s.deviceId === row.id),
        )
      )
        occupied.add(row.resourceId);
      for (const pending of pendingOpens.values()) {
        if (
          pending.resourceId === row.resourceId ||
          (pending.hostId === ready.hostId && pending.ids.has(row.id))
        )
          occupied.add(row.resourceId);
      }
    }
    const devices = reconcileMobileRoutes(routes, mobile).map((row) =>
      occupied.has(row.resourceId) ? { ...row, busy: true } : row,
    );
    const fingerprint = inventoryFingerprint([
      complete,
      devices,
      routes.map((route) => route.transportId),
    ]);
    const key = `${platform}:${hostId}`;
    let version = versions.get(key);
    if (version?.fingerprint !== fingerprint) {
      version = { fingerprint };
      versions.set(key, version);
    }
    return { complete, devices, routes, version };
  });

  const retire = (binding: MobileBinding, lost: boolean) =>
    publish(
      (state) => ({
        ...state,
        sessions: state.sessions.filter((s) => s !== binding.session),
      }),
      !lost,
    );

  const monitor = Effect.fn("DeviceService.monitor")(function* (binding: MobileBinding) {
    const poll = Effect.sleep(mobile.pollMs ?? 1500).pipe(
      Effect.andThen(binding.validate),
      Effect.forever,
      Effect.ignore,
    );
    yield* Effect.raceFirst(poll, onAbort(binding.signal));
    if (!binding.stop.signal.aborted) yield* retire(binding, true);
  });

  const openSelected: DeviceService["Service"]["openSelected"] = Effect.fn(
    "DeviceService.openSelected",
  )(function* ({ threadId, hostId, selection, platform: requested, workspaceRoot }) {
    if (selection.policy !== "fragpipe") return yield* mobileFailure("invalid_request");
    const host = yield* resolveHost(hostId);
    const summary = yield* host.summary;
    if (summary.kind === "simlock") return yield* mobileFailure("unavailable");
    const available = summary.platforms.filter((p) => p.available);
    const platform = requested ?? (available.length === 1 ? available[0]!.platform : undefined);
    if (!platform) return yield* mobileFailure("ambiguous_target");
    const availability = yield* ensurePlatform(host, platform);
    const ready = yield* agentReadinessIfSupported(hostId);
    if (!ready || hosts.get(hostId) !== host) return yield* mobileFailure("unauthorized");
    const owner = yield* mobileHostId(hostId, ready.run);
    const profilesAvailable = availability.reason !== SSH_AVD_MANAGER_MISSING;
    const first = yield* snapshot(ready, owner, platform, profilesAvailable);
    const revision = yield* nextRevision(ready, summary.kind === "local");
    const inventory: Inventory = {
      schema: 1,
      hostId: owner,
      revision,
      complete: first.complete,
      devices: first.devices,
    };
    const cliError = (error: unknown) =>
      isToolFailure(error) ? error : mobileFailure("unavailable");
    const meta = yield* Effect.tryPromise({
      try: () => fragpipe.decide(inventory, platform, selection, workspaceRoot ?? "/"),
      catch: cliError,
    });
    const { resourceId } = meta;
    const selected = first.devices.find((row) => row.id === meta.deviceId);
    if (!first.complete) return yield* mobileFailure("inventory_incomplete");
    if (
      meta.hostId !== owner ||
      meta.revision !== revision ||
      !selected ||
      (selection.simulator !== undefined && selected.id !== selection.simulator) ||
      selected.resourceId !== resourceId ||
      selected.platform !== platform ||
      (meta.action === "boot") !== (selected.state === "stopped")
    )
      return yield* mobileFailure("identity_conflict");
    if (selected.busy) return yield* mobileFailure("device_busy");
    if (selected.locked) return yield* mobileFailure("device_locked");
    if (!selected.authorized || selected.blockers.length)
      return yield* mobileFailure("unavailable");
    const claim = Symbol();
    let published: MobileBinding | undefined;
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({ try: () => fragpipe.hold(resourceId), catch: cliError }),
      (lease) =>
        Effect.gen(function* () {
          if (!lease) return yield* mobileFailure("device_busy");
          const revoked =
            selected.kind === "physical" ? mobile.shares?.revoked?.(resourceId) : undefined;
          const { authority, stop, fault, signal } = bindingLifetime(
            lease,
            ready.devices.disconnected,
            revoked,
          );
          const checkHost = Effect.gen(function* () {
            const settings = yield* readDeviceSettings;
            const current = yield* host.current;
            if (
              signal.aborted ||
              !settings.enabled ||
              !settings.agentAccessEnabled ||
              hosts.get(hostId) !== host ||
              !current ||
              // LocalDeviceHost rebuilds operations for each current read.
              (hostId === LOCAL_DEVICE_HOST_ID
                ? current.run !== ready.run ||
                  current.hub.origin !== ready.hub.origin ||
                  current.hub.token !== ready.hub.token
                : current.devices !== ready.devices)
            )
              return yield* mobileFailure("device_disconnected");
          });
          yield* checkHost;
          const currentAvailability =
            summary.kind === "ssh" && platform === "android"
              ? yield* ensurePlatform(host, platform)
              : availability;
          const fresh = yield* snapshot(
            ready,
            owner,
            platform,
            currentAvailability.reason !== SSH_AVD_MANAGER_MISSING,
          );
          if (!fresh.complete) return yield* mobileFailure("inventory_incomplete");
          const route = fresh.routes.find(({ row }) => row.id === meta.deviceId);
          if (fresh.devices.some((row) => row.resourceId === resourceId && row.busy))
            return yield* mobileFailure("device_busy");
          if (!route || fresh.version !== first.version)
            return yield* mobileFailure("device_disconnected");
          const ids = new Set<string>();
          const otherPhones =
            selected.kind === "physical" ? new Map<string, MobileRoute>() : undefined;
          for (const candidate of fresh.routes) {
            const { row } = candidate;
            if (row.resourceId === resourceId) ids.add(row.id);
            if (row.kind === "physical" && row.id !== selected.id)
              otherPhones?.set(row.id, candidate);
          }
          if (selected.provider === "avd") {
            ids.add(selected.avd);
            if (meta.action === "boot") yield* checkEmulatorBoot(owner, selected.id);
          }
          // Check and install the local exclusion in one turn. No I/O or lifecycle
          // permit spans boot. The external holder remains authoritative throughout.
          yield* lifecycleLock.withPermit(
            Effect.gen(function* () {
              const { state } = yield* SynchronizedRef.get(stateRef);
              if (
                state.sessions.some(
                  (s) =>
                    legacyResources.get(s) === resourceId ||
                    (s.hostId === hostId && ids.has(s.deviceId)),
                )
              )
                return yield* mobileFailure("device_busy");
              for (const pending of pendingOpens.values())
                if (
                  pending.resourceId === resourceId ||
                  (pending.hostId === hostId && !pending.ids.isDisjointFrom(ids))
                )
                  return yield* mobileFailure("device_busy");
              pendingOpens.set(claim, { hostId, ids, resourceId, exclusive: true });
            }),
          );
          yield* checkHost;
          const duringStart = Effect.gen(function* () {
            yield* Effect.sleep(mobile.pollMs ?? 1500);
            yield* checkHost;
            if (meta.action === "use") yield* readRoute(selected.id);
            else if (platform === "ios") {
              const { devices } = yield* ready.devices.list;
              if (!devices.some((device) => device.id === selected.id))
                return yield* mobileFailure("device_disconnected");
            }
          }).pipe(
            Effect.forever,
            Effect.mapError(() => mobileFailure("device_disconnected")),
          );
          const start = startDevice(
            host,
            ready,
            { hostId, ...route.device },
            { threadId, hostId, platform, deviceId: selected.id },
            { workspaceRoot },
            meta.bootTimeoutSeconds,
          ).pipe(
            Effect.raceFirst(duringStart),
            Effect.raceFirst(
              onAbort(authority).pipe(
                Effect.andThen(() => Effect.fail(mobileFailure("device_disconnected"))),
              ),
            ),
            Effect.mapError((error) =>
              error._tag === "DeviceOperationError" ||
              (error._tag === "DeviceBootError" && error.diagnostics?.includes("exited"))
                ? mobileFailure("device_disconnected")
                : error,
            ),
          );
          let booted = selected.id;
          const readRoute = Effect.fn("DeviceService.readRoute")(
            function* (id: string | undefined) {
              yield* checkHost;
              const next = yield* discoverMobile(ready, owner, platform, mobile, id, otherPhones);
              yield* checkHost;
              const matches = next.routes.filter(
                ({ row }) =>
                  row.resourceId === resourceId &&
                  row.state === "running" &&
                  (!id || row.id === id),
              );
              const current = matches[0];
              if (
                !next.complete ||
                matches.length !== 1 ||
                !current ||
                (booted !== selected.id && current.row.id !== booted) ||
                ((platform === "ios" || meta.action === "use") &&
                  current.transportId !== route.transportId) ||
                (meta.action === "use" &&
                  (current.row.model !== selected.model || current.row.abi !== selected.abi)) ||
                reconcileMobileRoutes(next.routes, mobile).some(
                  (row) => row.resourceId === resourceId && (row.busy || row.blockers.length > 0),
                )
              )
                return yield* mobileFailure("device_disconnected");
              return current;
            },
            Effect.mapError(() => mobileFailure("device_disconnected")),
          );
          booted = yield* start;
          const resolved = yield* readRoute(meta.action === "use" ? selected.id : undefined);
          if (resolved.row.locked) return yield* mobileFailure("device_locked");
          const device = { hostId, ...resolved.device };
          ids.add(device.id);
          const session: DeviceSession = {
            threadId,
            hostId,
            platform,
            deviceId: device.id,
            openedAt: DateTime.formatIso(yield* DateTime.now),
          };
          const name = yield* agentDeviceSession(
            threadId,
            hostId,
            SecureRandom.uuidV4Unsafe(),
          ).pipe(Effect.provideService(Digest.Digest, digest));
          const validate = readRoute(device.id).pipe(
            Effect.filterOrFail(
              (live) =>
                live.transportId === resolved.transportId &&
                live.row.model === resolved.row.model &&
                live.row.abi === resolved.row.abi,
              () => mobileFailure("device_disconnected"),
            ),
            Effect.tapError((error) => Effect.sync(() => fault.abort(error.mobile))),
          );
          let adapter: X86SimAgentAdapter | undefined;
          if (resolved.row.provider === "x86sim") {
            const folder = resolved.transportId;
            if (typeof folder !== "string") return yield* mobileFailure("identity_conflict");
            adapter = new X86SimAgentAdapter({ host: ready.devices, device, folder, signal });
          }
          const binding: MobileBinding = {
            session,
            route: resolved,
            name,
            ready,
            lease,
            authority,
            claim,
            stop,
            signal,
            validate,
            adapter,
            invalidate: () => fault.abort(mobileFailure("device_disconnected").mobile),
            pending: new Set(),
            drained: Promise.withResolvers<boolean>(),
          };
          yield* lifecycleLock.withPermit(
            Effect.gen(function* () {
              yield* checkHost;
              const { state } = yield* SynchronizedRef.get(stateRef);
              if (
                state.sessions.some(
                  (s) =>
                    legacyResources.get(s) === resourceId ||
                    (s.hostId === hostId && ids.has(s.deviceId)),
                )
              )
                return yield* mobileFailure("device_busy");
              if (signal.aborted) return yield* mobileFailure("device_disconnected");
              published = binding;
              bound.set(session, binding);
              recordOpen(session);
              yield* publish((s) => ({
                ...s,
                sessions: [...s.sessions, session],
                devices: [
                  ...s.devices.filter(
                    (d) => d.hostId !== hostId || (d.id !== device.id && d.id !== selected.id),
                  ),
                  device,
                ],
              }));
              yield* monitor(binding).pipe(Effect.interruptible, Effect.forkIn(serviceScope));
            }).pipe(Effect.uninterruptible),
          );
          return yield* whileConnected(
            binding,
            Effect.gen(function* () {
              const dir = ready.agentDevice?.adbGuardDir;
              if (!adapter) {
                if (!dir) return yield* mobileFailure("unavailable");
                if (typeof resolved.transportId !== "number")
                  return yield* mobileFailure("identity_conflict");
                const args = [
                  "-c",
                  transportPin,
                  "pin",
                  dir,
                  device.id,
                  String(resolved.transportId),
                  name,
                ];
                yield* Effect.gen(function* () {
                  const result = yield* ready.run("sh", [...args, "bind"]);
                  if (result.code !== 0) return yield* mobileFailure("unavailable");
                  binding.unpin = ready
                    .run("sh", [...args, "release"])
                    .pipe(Effect.map((ret) => ret.code === 0));
                }).pipe(Effect.uninterruptible);
              }
              const agent = yield* service.agentTarget(session);
              const targetArgs = [
                ...(agent.agentDeviceId === null
                  ? []
                  : [
                      "--platform",
                      platform,
                      platform === "ios" ? "--udid" : "--serial",
                      agent.agentDeviceId,
                    ]),
                ...agent.args,
              ];
              const launcher = yield* service.agentLauncher({ ...session, targetArgs });
              yield* validate;
              if (Option.isNone(launcher) || signal.aborted)
                return yield* mobileFailure("device_disconnected");
              return {
                device,
                agentDevice: { command: launcher.value, targetArgs: [], session: agent.session },
                capabilities:
                  adapter?.capabilities ??
                  (["mobile.status", "mobile.logs", "mobile.debug-file"] as const),
                selectionMeta: { ...meta, deviceId: device.id },
              };
            }),
          ).pipe(
            Effect.mapError((error) =>
              signal.aborted ? mobileFailure("device_disconnected") : error,
            ),
          );
        }),
      (lease, exit) =>
        Effect.gen(function* () {
          if (!published) {
            pendingOpens.delete(claim);
            if (lease)
              yield* Effect.tryPromise({
                try: lease.release,
                catch: () => mobileFailure("device_disconnected"),
              }).pipe(Effect.ignore);
          } else if (Exit.isFailure(exit)) {
            yield* retire(published, published.signal.aborted);
            yield* Effect.promise(() => published!.drained.promise);
          }
        }),
    );
  });

  const refreshAfterShutdown = (ready: DeviceReadiness) =>
    refresh(ready).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Device discovery unavailable after shutdown", { cause }),
      ),
    );

  const shutdownDevice = Effect.fn("DeviceService.shutdownDevice")(function* (
    ready: DeviceReadiness,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ) {
    yield* ready.devices.shutdown({ id: deviceId, platform });
    yield* publish((state) => ({
      ...state,
      devices: state.devices.map((device) =>
        device.hostId === ready.hostId && device.id === deviceId
          ? { ...device, booted: false }
          : device,
      ),
    }));
  });

  const close: DeviceService["Service"]["close"] = Effect.fn("DeviceService.close")(
    function* (input) {
      // Open publishes under the same lock; an old close must not release a reopened claim.
      const closing = yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          for (const [pending, cancel] of pendingShareOpens) {
            if (
              input.threadId === pending.threadId &&
              (!input.hostId || input.hostId === pending.hostId) &&
              (!input.deviceId || input.deviceId === pending.deviceId)
            ) {
              Deferred.doneUnsafe(cancel, Effect.void);
            }
          }
          const { state } = yield* SynchronizedRef.get(stateRef);
          const matches = (session: DeviceSession) =>
            session.threadId === input.threadId &&
            (input.hostId === undefined || session.hostId === input.hostId) &&
            (input.deviceId === undefined || session.deviceId === input.deviceId);
          const closing = state.sessions.filter(matches);
          // A disconnect can already have removed the session from state while
          // its holder is still draining. Join that exact generation as well.
          const receipts = [...bound.values()].filter(({ session }) => matches(session));
          // Retain the exact generation across all awaits. A monitor can retire a
          // later target while the first device is still shutting down.
          const targets = closing.map((session) => ({ session, binding: bound.get(session) }));
          const ending = input.shutdown
            ? state.sessions.filter((session) =>
                closing.some(
                  (closed) =>
                    closed.hostId === session.hostId && closed.deviceId === session.deviceId,
                ),
              )
            : closing;
          for (const session of ending) {
            if (bound.has(session)) continue;
            const host = yield* resolveHost(session.hostId);
            if (isShare(host)) {
              yield* host.release(session);
              yield* publishShare(host);
              continue;
            }
            const ready = yield* host.current;
            // A lost SSH tunnel does not establish that the remote daemon stopped.
            if (!ready && (yield* host.summary).kind === "ssh")
              return yield* new DeviceHostUnavailableError({
                hostId: session.hostId,
                hostLabel: host.label,
                reason: "Device host is reconnecting. Retry close after it reconnects.",
              });
            if (ready?.releaseAgentSession) {
              const name = yield* agentDeviceSession(
                session.threadId,
                session.hostId,
                session.deviceId,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              yield* ready.releaseAgentSession(name, session.deviceId);
            }
          }
          if (input.shutdown) {
            for (const session of ending) {
              const binding = bound.get(session);
              if (binding) yield* binding.validate.pipe(Effect.mapError(interrupted));
            }
            yield* releaseLaunchers(ending);
            for (const { session, binding } of targets) {
              if (session.hostId === share?.id) continue;
              if (ended.has(session)) return yield* interrupted();
              if (binding) {
                // Validate again after launcher cleanup and any earlier shutdown.
                // Stop transport monitoring before intentional disappearance, but
                // keep authority loss fatal until the power-off request finishes.
                yield* binding.validate.pipe(Effect.mapError(interrupted));
                if (binding.signal.aborted) return yield* interrupted();
                binding.stop.abort(mobileFailure("device_disconnected").mobile);
                yield* drainMobile(binding).pipe(
                  Effect.andThen(shutdownDevice(binding.ready, session.deviceId, session.platform)),
                  Effect.raceFirst(
                    onAbort(binding.authority).pipe(
                      Effect.andThen(() => Effect.fail(interrupted())),
                    ),
                  ),
                  Effect.ensuring(retire(binding, false)),
                );
                continue;
              }
              const ready = yield* currentReadiness(session.hostId);
              if (!ready)
                return yield* new DeviceHostUnavailableError({
                  hostId: session.hostId,
                  reason: "Device host is not running. Reconnect before retrying close.",
                });
              yield* shutdownDevice(ready, session.deviceId, session.platform);
            }
          }
          yield* publish(
            (current) => ({
              ...current,
              sessions: current.sessions.filter((session) => !ending.includes(session)),
            }),
            true,
          );
          for (const binding of receipts) {
            if (!(yield* Effect.promise(() => binding.drained.promise))) {
              return yield* new DeviceOperationError({
                operation: "release mobile lease",
                reason: "request_failed",
                cause: mobileFailure("device_disconnected"),
              });
            }
          }
          return closing;
        }),
      );
      if (input.shutdown)
        yield* Effect.forEach(
          closing,
          (session) =>
            currentReadiness(session.hostId).pipe(
              Effect.flatMap((ready) => (ready ? refreshAfterShutdown(ready) : Effect.void)),
            ),
          { discard: true },
        );
    },
  );

  // Sessions retire before the power-off, while their agent-device sessions can still close the app;
  // agent-device keeps a claim whose app close fails.
  const shutdown: DeviceService["Service"]["shutdown"] = Effect.fn("DeviceService.shutdown")(
    function* (input) {
      const host = yield* resolveHost(input.hostId);
      if (isShare(host))
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          reason: "Close the shared phone from its owning thread instead.",
        });
      const binding = bindingFor(host.id, input.deviceId);
      if (binding) return yield* close({ ...binding.session, shutdown: true });
      yield* publish((current) => ({
        ...current,
        sessions: current.sessions.filter(
          (session) => !(session.hostId === host.id && session.deviceId === input.deviceId),
        ),
      }));
      const ready = yield* readiness(host.id);
      yield* shutdownDevice(ready, input.deviceId, input.platform);
      yield* refreshAfterShutdown(ready);
    },
  );

  const screenshot: DeviceService["Service"]["screenshot"] = Effect.fn("DeviceService.screenshot")(
    function* (input) {
      if ("threadId" in input && ended.has(input as DeviceSession)) return yield* interrupted();
      const { ready, device, run } = yield* resolveDevice(input.hostId, input.deviceId);
      const bytes =
        share && ready.hostId === share.id
          ? yield* share.use(input, ({ ready, serial }) =>
              ready.devices.screenshot({ ...device, id: serial }),
            )
          : yield* run(ready.devices.screenshot(device));
      const png = extractPng(bytes);
      if (png === undefined) {
        return yield* new DeviceOperationError({
          operation: "screenshot",
          reason: "hub_rejected",
          cause: `The hub returned ${bytes.length} bytes without a complete PNG.`,
        });
      }
      return { device, png };
    },
  );

  const resolveDevice = Effect.fn("DeviceService.resolveDevice")(function* (
    hostId: DeviceHostId | undefined,
    deviceId: DeviceId,
  ) {
    const host = yield* resolveHost(hostId);
    const binding = bindingFor(host.id, deviceId);
    const ready = binding?.ready ?? (yield* readiness(host.id));
    const { state } = yield* SynchronizedRef.get(stateRef);
    const device =
      findDevice(state, host.id, deviceId) ?? findDevice(yield* refresh(ready), host.id, deviceId);
    if (!device) return yield* new DeviceNotFoundError({ hostId: host.id, deviceId });
    const run = <A, E>(op: Effect.Effect<A, E>) =>
      binding
        ? whileConnected(
            binding,
            binding.validate.pipe(
              Effect.mapError(interrupted),
              Effect.andThen(op),
              // The hub addresses screenshots by serial. Discard a result if
              // the serial changed hands between dispatch and response.
              Effect.tap(() => binding.validate.pipe(Effect.mapError(interrupted))),
            ),
          )
        : op;
    return { ready, device, run };
  });

  const detail: DeviceService["Service"]["detail"] = Effect.fn("DeviceService.detail")(
    function* (input) {
      const { ready, device, run } = yield* resolveDevice(input.hostId, input.deviceId);
      const read =
        share && ready.hostId === share.id
          ? yield* share.use(input, ({ ready, serial }) =>
              readDeviceDetail(ready, "android", serial),
            )
          : yield* run(readDeviceDetail(ready, device.platform, device.id));
      return {
        hostId: ready.hostId,
        deviceId: device.id,
        settings: read.settings,
        foregroundApp: read.foregroundApp,
        readAt: DateTime.formatIso(yield* DateTime.now),
      };
    },
  );

  const action: DeviceService["Service"]["action"] = Effect.fn("DeviceService.action")(
    function* (input) {
      const { ready, device, run } = yield* resolveDevice(input.hostId, input.deviceId);
      if (share && ready.hostId === share.id) {
        yield* share.use(input, ({ ready, serial }) =>
          runDeviceAction(ready, "android", { ...input, deviceId: serial }),
        );
        return yield* detail(input);
      }
      yield* run(runDeviceAction(ready, device.platform, input));
      return yield* detail({ hostId: ready.hostId, deviceId: device.id });
    },
  );

  const sessionsForThread: DeviceService["Service"]["sessionsForThread"] = (threadId) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.map(({ state }) => state.sessions.filter((session) => session.threadId === threadId)),
    );

  const agentClaims: DeviceService["Service"]["agentClaims"] = Effect.fn(
    "DeviceService.agentClaims",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* Effect.filter(
      state.sessions.filter(
        (session) =>
          session.threadId !== input.threadId &&
          session.hostId === input.hostId &&
          session.deviceId === input.deviceId,
      ),
      (session) =>
        agentDeviceSession(session.threadId, session.hostId, session.deviceId).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.map((name) => boundLaunchers.has(name) && !hostSessionLaunchers.has(name)),
        ),
    );
  });

  const releaseIdleClaim: DeviceService["Service"]["releaseIdleClaim"] = Effect.fn(
    "DeviceService.releaseIdleClaim",
  )(function* (claim, idle) {
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        const { state } = yield* SynchronizedRef.get(stateRef);
        // Identity, not thread/host/device: a reopened session is a new claim.
        if (bound.has(claim) || !state.sessions.includes(claim)) return false;
        if (!(yield* idle)) return false;
        const host = yield* resolveHost(claim.hostId);
        if (isShare(host)) return false;
        const ready = yield* host.current;
        if (!ready && (yield* host.summary).kind === "ssh") return false;
        if (ready?.releaseAgentSession) {
          const name = yield* agentDeviceSession(claim.threadId, claim.hostId, claim.deviceId).pipe(
            Effect.provideService(Digest.Digest, digest),
          );
          yield* ready.releaseAgentSession(name, claim.deviceId);
        }
        yield* publish((current) => ({
          ...current,
          sessions: current.sessions.filter((session) => session !== claim),
        }));
        return true;
      }),
    );
  });

  const locate = <T extends { readonly hostId: DeviceHostId }>(
    state: DeviceServiceState,
    input: { readonly hostId?: DeviceHostId | undefined; readonly deviceId: DeviceId },
    matches: ReadonlyArray<T>,
  ): Effect.Effect<Option.Option<T>, DeviceHostAmbiguousError | DeviceOnOtherHostError> => {
    const named = (id: DeviceHostId) => ({
      id,
      label: state.hosts.find((host) => host.id === id)?.label,
    });
    const onHost = matches.filter(
      (match) => input.hostId === undefined || match.hostId === input.hostId,
    );
    const hostIds = [...new Set(onHost.map((match) => match.hostId))];
    if (hostIds.length === 1) return Effect.succeedSome(onHost.at(-1)!);
    if (hostIds.length > 1) {
      return Effect.fail(
        new DeviceHostAmbiguousError({ deviceId: input.deviceId, hosts: hostIds.map(named) }),
      );
    }
    const elsewhere = [...new Set(matches.map((match) => match.hostId))];
    return input.hostId !== undefined && elsewhere.length > 0
      ? Effect.fail(
          new DeviceOnOtherHostError({
            deviceId: input.deviceId,
            host: named(input.hostId),
            hosts: elsewhere.map(named),
          }),
        )
      : Effect.succeedNone;
  };

  const locateDevice: DeviceService["Service"]["locateDevice"] = Effect.fn(
    "DeviceService.locateDevice",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* locate(
      state,
      input,
      state.devices.filter((device) => device.id === input.deviceId),
    );
  });

  const locateSession: DeviceService["Service"]["locateSession"] = Effect.fn(
    "DeviceService.locateSession",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* locate(
      state,
      input,
      state.sessions.filter(
        (session) => session.threadId === input.threadId && session.deviceId === input.deviceId,
      ),
    );
  });

  // Sessions live in memory, so this removes every launcher a previous run left behind.
  yield* pruneLaunchers;

  const service = {
    ...DeviceService.of({
      openSelected,
      checkDisconnect: Effect.fn("DeviceService.checkDisconnect")(function* (thread, host, id) {
        const target = targetsBeforeLoss
          .get(thread)
          ?.findLast(
            (session) => (!host || host === session.hostId) && (!id || id === session.deviceId),
          );
        if (target && ended.has(target)) return yield* mobileFailure("device_disconnected");
      }),
      testHost,
      updateTool: Effect.fn("DeviceService.updateTool")(function (tool) {
        return lifecycleLock.withPermit(
          Effect.gen(function* () {
            if (!installTool)
              return yield* new DeviceOperationError({
                operation: "update device tool",
                reason: "request_failed",
                cause: new Error("Tool installation is unavailable in this device service."),
              });
            yield* installTool(tool);
            return yield* inspect;
          }),
        );
      }),
      retryHost,
      inspect,
      simlockIdentity: Effect.fn("DeviceService.simlockIdentity")(function () {
        return Effect.fail(
          new DeviceSimlockIdentityError({
            reason: "Simlock hosts are unavailable in this device service.",
          }),
        );
      }),
      agentTarget: Effect.fn("DeviceService.agentTarget")(function* (input) {
        const host = yield* resolveHost(input.hostId);
        const binding = bindingFor(input.hostId, input.deviceId);
        if (binding && binding.session.threadId !== input.threadId) return yield* busy();
        if (binding?.adapter) {
          if (binding.signal.aborted) return yield* interrupted();
          return {
            agentDeviceId: null,
            session: binding.name,
            args: [],
            installDirectory: undefined,
          };
        }
        const ready = binding?.ready ?? (yield* agentReadinessIfSupported(input.hostId));
        if (!ready)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason:
              "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
          });
        if (isShare(host)) {
          return yield* host.use(input, ({ ready, serial }) =>
            Effect.gen(function* () {
              if (!ready.agentDevice)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  reason: "The phone's agent daemon is unavailable.",
                });
              const configPath = yield* configureAgent(host.id, ready.agentDevice, input.deviceId);
              const session = yield* agentDeviceSession(
                input.threadId,
                host.id,
                input.deviceId,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              return {
                agentDeviceId: serial,
                session,
                args: ["--config", configPath, "--session", session],
              };
            }),
          );
        }
        const { configPath, agentDeviceId, boundSession, installDirectory } =
          yield* lifecycleLock.withPermit(
            Effect.gen(function* () {
              if (hosts.get(host.id) !== host)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  hostLabel: host.label,
                  reason: "Host configuration changed. Retry the operation.",
                });
              if (ready.devices.agentEndpoint) {
                const endpoint = yield* ready.devices.agentEndpoint(input.deviceId);
                return {
                  configPath: yield* configureAgent(input.hostId, endpoint, input.deviceId),
                  agentDeviceId: endpoint.agentDeviceId,
                  boundSession: endpoint.session,
                  installDirectory: endpoint.installDirectory,
                };
              }
              if (!ready.agentDevice)
                return yield* new DeviceHostUnavailableError({
                  hostId: host.id,
                  hostLabel: host.label,
                  reason: "This host has no agent-device daemon.",
                });
              return {
                configPath: yield* configureAgent(input.hostId, ready.agentDevice),
                agentDeviceId: input.deviceId,
                boundSession: undefined,
                installDirectory: undefined,
              };
            }),
          );
        const ownSession =
          binding?.name ??
          (yield* agentDeviceSession(input.threadId, input.hostId, input.deviceId).pipe(
            Effect.provideService(Digest.Digest, digest),
          ));
        if (boundSession) hostSessionLaunchers.add(ownSession);
        const session = boundSession ?? ownSession;
        return {
          agentDeviceId,
          session,
          args: ["--config", configPath, "--session", session],
          installDirectory,
        };
      }),
      agentLauncher: Effect.fn("DeviceService.agentLauncher")(function* ({
        targetArgs,
        ...target
      }) {
        if (!launchers)
          return yield* new DeviceHostUnavailableError({
            hostId: target.hostId,
            reason: "Agent launchers are unavailable in this device service.",
          });
        const binding = bindingFor(target.hostId, target.deviceId);
        if (binding && binding.session.threadId !== target.threadId) return yield* busy();
        const session =
          binding?.name ??
          (yield* agentDeviceSession(target.threadId, target.hostId, target.deviceId).pipe(
            Effect.provideService(Digest.Digest, digest),
          ));
        return yield* launcherLock.withPermit(
          Effect.gen(function* () {
            const { state } = yield* SynchronizedRef.get(stateRef);
            if (
              binding?.signal.aborted ||
              binding !== bindingFor(target.hostId, target.deviceId) ||
              !state.sessions.some(
                (live) =>
                  (!binding || live === binding.session) &&
                  live.threadId === target.threadId &&
                  live.hostId === target.hostId &&
                  live.deviceId === target.deviceId,
              )
            )
              return Option.none();
            if (share && target.hostId === share.id) {
              return yield* share.use(target, ({ ready, serial }) =>
                Effect.gen(function* () {
                  if (!ready.agentDevice) return Option.none();
                  const configPath = yield* configureAgent(
                    share.id,
                    ready.agentDevice,
                    target.deviceId,
                  );
                  const args = [
                    "--platform",
                    "android",
                    "--serial",
                    serial,
                    "--config",
                    configPath,
                    "--session",
                    session,
                  ];
                  if (
                    args.length !== targetArgs.length ||
                    args.some((arg, i) => arg !== targetArgs[i])
                  )
                    return Option.none();
                  const launcher = yield* launchers.bind({ session, targetArgs: args });
                  boundLaunchers.set(session, launcher);
                  // The isolated daemon is stopped on revocation, never by running a stale launcher.
                  hostSessionLaunchers.add(session);
                  return Option.some(launcher);
                }),
              );
            }
            // A second lookup must not replace the live socket or its pinned arguments.
            const existing = binding && boundLaunchers.get(session);
            if (existing) return Option.some(existing);
            const launcher = yield* launchers.bind({
              session,
              targetArgs: binding?.adapter ? [] : targetArgs,
              ...(binding && { backend: sessionBackend(binding) }),
            });
            if (binding?.signal.aborted) return Option.none();
            // Retirement drains the adapter directly, not via a second CLI process.
            if (binding?.adapter) hostSessionLaunchers.add(session);
            boundLaunchers.set(session, launcher);
            return Option.some(launcher);
          }),
        );
      }),
      state: SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state)),
      subscribe: PubSub.subscribe(statePubSub),
      configure,
      list,
      open,
      close,
      shutdown,
      detail,
      action,
      screenshot,
      locateDevice,
      locateSession,
      readiness,
      readinessIfSupported,
      agentReadinessIfSupported,
      currentReadiness,
      sessionsForThread,
      agentClaims,
      releaseIdleClaim,
    }),
    setHostStatus,
    withLifecycleLock: lifecycleLock.withPermit,
    refreshHosts: Effect.gen(function* () {
      const summaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
      const unchanged = (id: DeviceHostId) =>
        hosts.has(id) && hosts.get(id) === publishedHosts.get(id);
      yield* publish((state) => ({
        ...state,
        hosts: summaries,
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => unchanged(id)),
        ),
        devices: state.devices.filter((device) => unchanged(device.hostId)),
        sessions: state.sessions.filter((session) => unchanged(session.hostId)),
      }));
      publishedHosts = new Map(hosts);
    }),
  };
  return service;
});

/** @public */
export const make = Effect.gen(function* () {
  const localHost = yield* DeviceHost.DeviceHost;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const scope = yield* Scope.Scope;
  const hosts = yield* DeviceHost.makeDeviceHostRegistry(localHost);
  const sharedPhone = yield* Effect.serviceOption(AndroidShare.AndroidShareDeviceHost);
  if (Option.isSome(sharedPhone) && !hosts.has(sharedPhone.value.id)) {
    hosts.set(sharedPhone.value.id, sharedPhone.value);
  }
  const digest = yield* Digest.Digest;
  const configPath = (hostId: DeviceHostId, deviceId?: DeviceId, directory = config.stateDir) =>
    agentDeviceConfigPath(directory, hostId, path, deviceId).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
  const configureAgent = Effect.fn("DeviceService.configureAgent")(
    function* (
      hostId: DeviceHostId,
      endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
      deviceId?: DeviceId,
    ) {
      const file = yield* configPath(
        hostId,
        deviceId,
        hostId === AndroidShare.hostId ? endpoint.stateDir : undefined,
      );
      yield* writeAgentDeviceConfig(file, endpoint);
      return file;
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({
          operation: "configure agent",
          reason: "settings_failed",
          cause,
        }),
    ),
  );
  const agentCli = resolveNodeExecutable("Device automation").pipe(
    Effect.andThen(ensureAgentDevice(config.baseDir)),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.map((tool) => tool.entryPath),
    Effect.mapError((error) =>
      error._tag === "NodeRuntimeUnavailableError"
        ? new DeviceHostUnavailableError({
            hostId: LOCAL_DEVICE_HOST_ID,
            hostLabel: LOCAL_DEVICE_HOST_LABEL,
            reason: nodeRuntimeUnavailableMessage("Device automation"),
            cause: error,
          })
        : new DeviceOperationError({
            operation: "install agent CLI",
            reason: "command_failed",
            cause: error,
          }),
    ),
  );
  // Retirement closes the session socket first. Keep the server's close command
  // separate so the stock daemon can release its claim without reopening that socket.
  const stockClose = new Map<string, { session: string; args: string[] }>();
  const launchers: AgentDeviceLaunchers = {
    bind: Effect.fn("DeviceService.bindLauncher")(
      function* (input) {
        if (input.backend?.execute)
          return yield* bindAgentDeviceLauncher({
            entryPath: undefined,
            stateDir: config.stateDir,
            ...input,
          });
        const entryPath = yield* agentCli;
        // The unbound launcher stays current for agents that still call it with flags.
        const shimDir = yield* ensureAgentDeviceShim({ entryPath, stateDir: config.stateDir });
        const launcher = yield* bindAgentDeviceLauncher({
          entryPath,
          stateDir: config.stateDir,
          ...input,
        });
        if (input.backend) {
          stockClose.set(launcher, {
            session: input.session,
            args: [path.join(shimDir, "agent-device-launcher.mjs"), "close", ...input.targetArgs],
          });
        }
        return launcher;
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchTags({
        NodeRuntimeUnavailableError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: nodeRuntimeUnavailableMessage("Device automation"),
              cause,
            }),
          ),
        PlatformError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: "Could not prepare the agent-device launcher.",
              cause,
            }),
          ),
      }),
    ),
    prune: (live) => {
      for (const [launcher, { session }] of stockClose) {
        if (!live.has(session)) stockClose.delete(launcher);
      }
      return pruneAgentDeviceLaunchers({ stateDir: config.stateDir, live }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    },
    // Selected sessions require positive daemon cleanup evidence before close succeeds.
    release: (launcher) =>
      resolveNodeExecutable("Device automation").pipe(
        Effect.flatMap((node) =>
          runner.run({
            command: node,
            args: stockClose.get(launcher)?.args ?? [
              path.join(path.dirname(launcher), "agent-device-launcher.mjs"),
              "close",
            ],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            timeout: "15 seconds",
            timeoutBehavior: "timedOutResult",
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.flatMap((result) => {
          const outcome = agentDeviceCloseOutcome(result);
          return outcome === "failed" || outcome === "timed-out"
            ? Effect.logWarning("Could not end the agent-device session", {
                launcher,
                outcome,
              }).pipe(Effect.as(false))
            : Effect.succeed(true);
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not end the agent-device session", { launcher, cause }),
        ),
        Effect.orElseSucceed(() => false),
      ),
  };
  const probeContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.probe>>>();
  const localTargetContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof isLocalSshDeviceHost>>>();
  const service = yield* makeWithHosts(
    hosts,
    (host) =>
      Effect.gen(function* () {
        if (yield* isLocalSshDeviceHost(host).pipe(Effect.provide(localTargetContext))) {
          return yield* localHost.summary;
        }
        return yield* SshDeviceHost.probe(host).pipe(Effect.provide(probeContext));
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "DeviceHostError" &&
          (isSshCommandError(error.cause) ||
            SshDeviceHost.isSshConnectError(error.cause) ||
            SshDeviceHost.isSshWindowsHostError(error.cause))
            ? new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason: sshProbeFailureMessage(error),
                cause: error,
              })
            : new DeviceOperationError({
                operation: "probe host",
                reason: "request_failed",
                cause: error,
              }),
        ),
      ),
    configureAgent,
    (tool) =>
      (tool === "hub" ? ensureDeviceHub(config.baseDir) : ensureAgentDevice(config.baseDir)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "update device tool",
              reason:
                cause.reason === "npm_not_found" ? "package_manager_missing" : "command_failed",
              // npm's stderr can carry registry credentials; expose only the reason and exit code.
              ...(cause.exitCode !== undefined ? { exitCode: cause.exitCode } : {}),
              cause,
            }),
        ),
      ),
    launchers,
    {
      runtimeBuild: yield* Config.String("CANICODE_X86SIM_RUNTIME_BUILD").pipe(
        Effect.orElseSucceed(() => undefined),
      ),
      ...Option.getOrUndefined(yield* Effect.serviceOption(MobileDevicePolicy)),
      fragpipeBin: yield* packagedFragpipe,
      runLocalNode: (args) =>
        resolveNodeExecutable("Device automation").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.flatMap((command) => runner.run({ command, args, timeout: 5000 })),
          Effect.mapError(() => mobileFailure("unavailable")),
        ),
    },
  );
  const hostContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.make>>>();
  const simlockContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SimlockDeviceHost.make>>>();
  const simlockAgentCli = Effect.fn("DeviceService.simlockAgentCli")(
    function* (hostId: string) {
      const nodePath = yield* resolveNodeExecutable("Device automation");
      const tool = yield* ensureAgentDevice(config.baseDir).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceHost.DeviceHostError({ hostId, step: "installing agent tools", cause }),
        ),
      );
      return { nodePath, entryPath: tool.entryPath };
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const configured = new Map<string, { config: DeviceHostConfig; scope: Scope.Closeable }>();
  const unchanged = (current: DeviceHostConfig, previous: DeviceHostConfig) =>
    current.kind === "ssh" && previous.kind === "ssh"
      ? current.label === previous.label &&
        current.target === previous.target &&
        current.port === previous.port &&
        current.identityFile === previous.identityFile
      : JSON.stringify(current) === JSON.stringify(previous);
  const reconcile = Effect.fn("DeviceService.reconcile")(function* (
    configuredHosts: ReadonlyArray<DeviceHostConfig>,
  ) {
    const next = yield* remoteSshDeviceHosts(configuredHosts).pipe(
      Effect.provide(localTargetContext),
    );
    const removed = yield* service.withLifecycleLock(
      Effect.gen(function* () {
        const removed: Array<{ id: string; scope: Scope.Closeable }> = [];
        for (const [id, previous] of configured) {
          if (next.some((host) => host.id === id && unchanged(host, previous.config))) continue;
          hosts.delete(id);
          configured.delete(id);
          removed.push({ id, scope: previous.scope });
        }
        if (removed.length > 0) yield* service.refreshHosts;
        return removed;
      }),
    );
    // Stop old writers before deleting config files or publishing replacements, without blocking healthy hosts.
    yield* Effect.forEach(
      removed,
      ({ id, scope }) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          yield* fs.remove(yield* configPath(id), { force: true }).pipe(Effect.ignore);
        }),
      { concurrency: 4, discard: true },
    );
    yield* service.withLifecycleLock(
      Effect.gen(function* () {
        let added = false;
        for (const host of next) {
          if (configured.has(host.id)) continue;
          added = true;
          const hostScope = yield* Scope.fork(scope);
          if (host.kind === "simlock") {
            // Closing this scope releases the host's leases back to the pool.
            const instance = yield* SimlockDeviceHost.make(
              host,
              simlockAgentCli(host.id),
              settings.getSettings.pipe(
                Effect.map((current) =>
                  current.simlockDeviceHosts.find((saved) => saved.id === host.id),
                ),
              ),
            ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(simlockContext));
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
            // Ask the gateway now, so a refused token shows in Settings before anyone opens a device.
            if ((yield* settings.getSettings).enableDeviceSupport)
              yield* instance
                .platformAvailability("ios")
                .pipe(
                  Effect.andThen(service.withLifecycleLock(service.refreshHosts)),
                  Effect.forkIn(hostScope),
                );
            continue;
          }
          const instance = yield* SshDeviceHost.make(
            host,
            (ready) =>
              (ready.agentDevice
                ? configureAgent(host.id, ready.agentDevice).pipe(Effect.asVoid)
                : Effect.void
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new DeviceHost.DeviceHostError({
                      hostId: host.id,
                      step: "configuring agent access",
                      cause: error,
                    }),
                ),
              ),
            (status, detail) =>
              service
                .setHostStatus(host.id, { status, ...(detail ? { detail } : {}) })
                .pipe(Effect.asVoid),
          ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(hostContext));
          hosts.set(host.id, instance);
          configured.set(host.id, { config: host, scope: hostScope });
        }
        // Refresh again after removed scopes closed so a late status write from an old host cannot linger.
        if (added || removed.length > 0) yield* service.refreshHosts;
      }),
    );
  });
  const changes = yield* settings.subscribeChanges;
  // Each kind has its own settings list; an id two lists share stays the first one's.
  const configuredHosts = (value: {
    readonly deviceHosts: ReadonlyArray<SshDeviceHostConfig>;
    readonly simlockDeviceHosts: ReadonlyArray<SimlockDeviceHostConfig>;
    readonly simlockDeviceHostsEnabled: boolean;
  }): ReadonlyArray<DeviceHostConfig> => {
    if (!value.simlockDeviceHostsEnabled) return value.deviceHosts;
    const hosts: Array<DeviceHostConfig> = [...value.deviceHosts];
    for (const host of value.simlockDeviceHosts) {
      if (!hosts.some((existing) => existing.id === host.id)) hosts.push(host);
    }
    return hosts;
  };
  yield* reconcile(configuredHosts(yield* settings.getSettings));
  yield* changes.pipe(
    Stream.runForEach((value) => reconcile(configuredHosts(value))),
    Effect.forkIn(scope),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(configured.values(), (value) => Scope.close(value.scope, Exit.void), {
      discard: true,
      concurrency: 4,
    }),
  );
  const simlockIdentity: DeviceService["Service"]["simlockIdentity"] = Effect.fn(
    "DeviceService.simlockIdentity",
  )(
    function* (input) {
      const environment = yield* HostProcess.Environment;
      const gatewayUrl = (
        input.gatewayUrl || SimlockDeviceHost.machineSimlockToken(environment)?.gatewayUrl
      )?.replace(/\/$/, "");
      if (!gatewayUrl)
        return yield* new DeviceSimlockIdentityError({
          reason: "This machine's agent-device does not point at a Simlock gateway.",
        });
      const savedHost =
        input.hostId === undefined
          ? undefined
          : (yield* settings.getSettings).simlockDeviceHosts.find(
              (host) => host.id === input.hostId,
            );
      const token = input.agentToken
        ? {
            agentToken: yield* requireSettingsSecret(secrets, input.agentToken),
            source: "entered" as const,
          }
        : yield* SimlockDeviceHost.resolveSimlockToken(secrets, gatewayUrl, savedHost, environment);
      if (!token)
        return yield* new DeviceSimlockIdentityError({
          reason: savedHost?.agentToken
            ? "The saved token is for another gateway. Enter one for this gateway."
            : "No agent token for this gateway on this machine.",
        });
      const identity = yield* SimlockDeviceHost.simlockIdentity(gatewayUrl, token.agentToken).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceSimlockIdentityError({
              reason: SimlockDeviceHost.describeGatewayFailure(
                cause,
                gatewayUrl,
                token.source === "env" ? "this machine" : "this environment",
              ),
            }),
        ),
      );
      if (identity.role !== "agent")
        return yield* new DeviceSimlockIdentityError({
          reason: `That is a ${identity.role} token. Create one with --role agent.`,
        });
      return { gatewayUrl, signedInAs: identity.name, tokenSource: token.source };
    },
    Effect.catchTags({
      ServerSettingsError: () =>
        Effect.fail(new DeviceSimlockIdentityError({ reason: "Could not read the saved token." })),
      SettingsSecretUnresolvedError: (error) =>
        Effect.fail(new DeviceSimlockIdentityError({ reason: error.message })),
    }),
    Effect.provide(simlockContext),
  );

  return {
    ...service,
    simlockIdentity,
  };
});

export const layer = Layer.effect(DeviceService, make).pipe(
  Layer.provide(LocalDeviceHost.layer),
  Layer.provide(SecretResolverLayer.layer),
);

export const stateStream = (service: DeviceService["Service"]): Stream.Stream<DeviceServiceState> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading so no change is lost.
      const subscription = yield* service.subscribe;
      const initial = yield* service.state;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.scoped);
