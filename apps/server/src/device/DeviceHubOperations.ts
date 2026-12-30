import * as NodeOS from "node:os";
import {
  DeviceBootError,
  type DeviceHostId,
  DeviceOperationError,
  type DevicePlatform,
  DeviceToolUnavailableError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { DeviceHostReady, DeviceOperations, HostDevice } from "./DeviceHost.ts";
import type { AndroidShareSnapshot } from "./AndroidShareReservation.ts";
import { identifyPhysicalDevice } from "./PhysicalDeviceIdentity.ts";

const BOOT_TIMEOUT = Duration.minutes(3);
const ANDROID_BOOT_COMPLETED_TIMEOUT = Duration.minutes(2);
// Poll every 1.5 s once adb is online so boot completion is noticed quickly without hammering SSH hosts.
const ANDROID_BOOT_POLL_INTERVAL = Duration.millis(1_500);
// Cold serve-emu startup (ffmpeg probe + scrcpy-server + capture start) can outlast the client's 15 s frame timer.
const ANDROID_BOOT_WARMUP_TIMEOUT = Duration.seconds(60);
const ANDROID_STREAM_POLL_INTERVAL = Duration.seconds(2);
const ANDROID_MAX_WARMUP_FAILURES = 2;
const ANDROID_EXIT_PROBE_TIMEOUT = Duration.seconds(2);
// Reserve two exit-confirmation probes plus their gap inside each deadline so exit checks never overshoot it.
const ANDROID_EXIT_CONFIRM_RESERVE_MS =
  Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT) * 2 + Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL);
// expo-device-hub 0.26.1 serve-emu middleware.js returns 503 with this message during its 5 s SPAWN_RETRY_COOLDOWN_MS.
const SERVE_EMU_COOLING_DOWN = /cooling down after a failure/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const SCREENSHOT_TIMEOUT = Duration.seconds(20);
// The hub's Android shutdown waits up to 30 s for the emulator to leave adb after the kill.
const ANDROID_SHUTDOWN_TIMEOUT = Duration.seconds(45);
const ADB_DEVICES_TIMEOUT = Duration.seconds(10);
// Let the hub's 30 s simctl timeout report its cause first.
const LIST_TIMEOUT_SECONDS = 40;
// expo-device-hub 0.19.1 reports a failed simulator listing only as text; its error ids are hashes.
const SIMULATOR_LIST_FAILED =
  /^\[apple-utils\] (?:Failed to (?:run `xcrun simctl list devices|parse JSON output:|list devices:)|`xcrun simctl list devices --json` did not respond within )/;
// The hub passes numeric display IDs that Xcode 26 rejects; iOS 27 needs them for multiple displays.
// expo-device-hub 0.22.1 returns no Android devices when avdmanager fails, before it runs adb.
const AVDMANAGER_LIST_FAILED = "[android-utils] Failed to run `avdmanager list avd`";
const GETPROP_LINE = /^\[([^\]]+)\]: \[(.*)\]$/;
const runsOnXcode26Runtime = (version: string) => Number(/^iOS (\d+)/.exec(version)?.[1]) <= 26;
const DEFAULT_DISPLAY_SCREENSHOT = `f=$(mktemp -t t3-screenshot) || exit 1
trap 'rm -f "$f"' 0
xcrun simctl io "$1" screenshot --type=png "$f" >/dev/null && base64 -i "$f"`;

const HubDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});
const HubDeviceList = Schema.Struct({
  simulators: Schema.Array(HubDevice),
  emulators: Schema.Array(HubDevice),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const HubActionResult = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.optional(Schema.String),
  serial: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const ServeEmuHealth = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

// Hub diagnostics can carry a whole stderr dump.
const boundDiagnostics = (text: string) =>
  text.length > 2_000 ? `${text.slice(0, 1_999).replace(/[\uD800-\uDBFF]$/u, "")}…` : text;

// The hub's `error` is a util.inspect of Node's exec error; the stack and the
// inspected fields follow the first frame, so keep the lines before it.
const errorHead = (error: string) => {
  const lines = error.split(/\r?\n/);
  const firstFrame = lines.findIndex((line) => /^\s+at /.test(line));
  return (firstFrame === -1 ? lines : lines.slice(0, firstFrame))
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
};

const vendorPrefix = (platform: DevicePlatform) =>
  platform === "ios" ? "/vendor/serve-sim" : "/vendor/serve-emu";

// Only the wire row goes to Fragpipe. The ADB transport generation stays private.
type MobileRow = {
  id: string;
  resourceId: string;
  name: string;
  model: string;
  abi: string;
  authorized: boolean;
  locked: boolean;
  busy: boolean;
  blockers: readonly string[];
  state: "running" | "stopped";
} & (
  | {
      platform: "android";
      kind: "physical";
      provider: "adb";
      transport: "wifi" | "usb";
      hardwareId: string;
      serial: string;
    }
  | {
      platform: "android";
      kind: "emulator";
      provider: "avd";
      transport: "emulator";
      avd: string;
      serial: string | null;
    }
  | {
      platform: "ios";
      kind: "simulator";
      provider: "x86sim";
      transport: "x86sim";
      udid: string;
      runtime: string;
    }
);

export interface MobileRoute {
  readonly row: MobileRow;
  readonly device: HostDevice;
  /** Verified adb transport number or Harbor simulator folder. Never sent to Fragpipe. */
  readonly transportId?: number | string;
}

export interface MobileDiscovery {
  readonly shares?: {
    readonly registry: {
      reconcile(
        rows: readonly MobileRow[],
        shares: readonly AndroidShareSnapshot[],
      ): readonly MobileRow[];
    };
    /** Null until the authoritative queue has been read, including at startup. */
    readonly snapshot: () => readonly AndroidShareSnapshot[] | null;
    readonly revoked?: (resourceId: string) => AbortSignal;
  };
  /** Harbor build, not the OS label shown by the hub. */
  readonly runtimeBuild?: string | undefined;
  readonly workerAvds?: ReadonlyMap<string, ReadonlySet<string>>;
}

export const avdResourceId = (host: string, avd: string) =>
  `avd:${host}:${encodeURIComponent(avd).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )}`;

export const runningAvdName = (run: DeviceHostReady["run"], serial: string) =>
  run("adb", ["-s", serial, "emu", "avd", "name"], { timeoutMs: 5000 }).pipe(
    Effect.map(({ code, stdout }) => {
      const name = stdout.split(/\r?\n/)[0]?.trim();
      return code === 0 && name && name !== "OK" && !name.startsWith("KO") ? name : undefined;
    }),
  );

export const mobileHostId = Effect.fn("DeviceHubOperations.mobileHostId")(function* (
  id: string,
  run: DeviceHostReady["run"],
) {
  if (id === "local" || id === "x86sim:local") return NodeOS.hostname().split(".")[0]!;
  // The settings id can be any SSH alias. Never key a lease by that alias.
  const result = yield* run("hostname", ["-s"], { timeoutMs: 5000 });
  const name = result.stdout.trim();
  if (result.code !== 0 || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(name) || name === "local")
    return yield* new DeviceToolUnavailableError({ reason: "Unknown mobile host identity." });
  return name;
});

export const workerSerial = (host: string, serial: string) =>
  host.toLowerCase() === "nomad" &&
  /^(?:emulator-555[48]|(?:127\.0\.0\.1|localhost):555[59])$/.test(serial);

// Resolve on the device host (including SSH), never relative to its working
// directory. Run exactly one executable: a broken PATH tool is not a miss.
const listAvdProfiles = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const dirs = (process.env.PATH || "").split(path.delimiter).filter(path.isAbsolute);
function executable(file) {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  try { fs.accessSync(file, fs.constants.X_OK); return true; }
  catch (error) { if (error.code !== "EACCES") throw error; return false; }
}
function onPath(name) {
  for (const dir of dirs) {
    const file = path.join(dir, name);
    if (executable(file)) return file;
  }
}
function* roots() {
  yield process.env.ANDROID_SDK_ROOT;
  yield process.env.ANDROID_HOME;
  // Keep the composed SDK path as well as the Nix symlink target.
  for (const [name, subdir] of [["adb", "platform-tools"], ["emulator", "emulator"]]) {
    const file = onPath(name);
    if (!file) continue;
    for (const bin of [file, fs.realpathSync(file)]) {
      const dir = path.dirname(bin);
      if (path.basename(dir) === subdir) yield path.dirname(dir);
    }
  }
}
function fromSdk() {
  const seen = new Set();
  for (const root of roots()) {
    if (!root || !path.isAbsolute(root) || seen.has(root)) continue;
    seen.add(root);
    const tools = path.join(root, "cmdline-tools");
    const latest = path.join(tools, "latest", "bin", "avdmanager");
    if (executable(latest)) return latest;
    if (fs.existsSync(tools)) {
      for (const version of fs.readdirSync(tools).sort()) {
        if (!/^\d+(?:\.\d+)*$/.test(version)) continue;
        const file = path.join(tools, version, "bin", "avdmanager");
        if (executable(file)) return file;
      }
    }
    const legacy = path.join(root, "tools", "bin", "avdmanager");
    if (executable(legacy)) return legacy;
  }
}
const file = onPath("avdmanager") || fromSdk();
if (!file) process.exit(127);
const result = spawnSync(file, ["list", "avd"], { stdio: "inherit", timeout: 9000, killSignal: "SIGKILL" });
process.exitCode = result.status ?? 1;`;

// The hub always allocates the first free console, even if it belongs to a
// stopped worker. Only Canix's dedicated user unit may boot this AVD on Nomad.
const NOMAD_AVD = "canix-pixel7-api35";
const NOMAD_PORT = 5560;
const NOMAD_UNIT = "mobile-emulator.service";
const nomadUnitPinned = (run: DeviceHostReady["run"]) =>
  run("systemctl", ["--user", "show", "--property=ExecStart", "--value", NOMAD_UNIT], {
    timeoutMs: 5000,
  }).pipe(
    Effect.map(({ code, stdout }) => {
      const [path, argv] = stdout.split(" ; ");
      const binary = path?.match(/^\{ path=(\/\S+\/emulator\/emulator)$/)?.[1];
      return (
        code === 0 &&
        binary !== undefined &&
        argv ===
          `argv[]=${binary} -avd ${NOMAD_AVD} -port ${NOMAD_PORT} -no-window -no-audio -no-boot-anim` &&
        !stdout.includes("\n{")
      );
    }),
  );

export const checkEmulatorBoot = (host: string, deviceId: string) =>
  host.toLowerCase() === "nomad" && deviceId !== NOMAD_AVD
    ? Effect.fail(
        new DeviceBootError({
          hostId: host,
          deviceId,
          reason: "launch_failed",
          diagnostics:
            "Nomad requires an explicit non-worker console port; the hub cannot pin one.",
          cause: "worker_port_reserved",
        }),
      )
    : Effect.void;

const parseProperties = (text: string) =>
  Object.fromEntries(
    text.split(/\r?\n/).flatMap((line) => {
      const match = GETPROP_LINE.exec(line.trim());
      return match ? [[match[1]!, match[2]!]] : [];
    }),
  ) as Record<string, string>;

const lockState = (text: string) => {
  const states = [
    ...text.matchAll(
      /\b(?:isKeyguardShowing|mKeyguardShowing|showingLockscreen|mShowingLockscreen)\s*[:=]\s*(true|false)\b/gi,
    ),
  ];
  return states.length ? states.some((s) => s[1]!.toLowerCase() === "true") : undefined;
};

const runningAndroid = Effect.fn("DeviceHubOperations.runningAndroid")(function* (
  run: DeviceHostReady["run"],
  host: string,
  serial: string,
  transportId: number,
): Effect.fn.Return<MobileRoute | undefined> {
  if (!Number.isSafeInteger(transportId) || transportId < 1) return;
  const shell = (...args: string[]) =>
    run("adb", ["-t", String(transportId), "shell", ...args], { timeoutMs: 5000 });
  const props = yield* shell("getprop");
  if (props.code !== 0) return;
  const properties = parseProperties(props.stdout);
  const model = properties["ro.product.model"];
  const abi = properties["ro.product.cpu.abi"];
  if (!model || !abi) return;
  const emulator = properties["ro.kernel.qemu"] === "1" || properties["ro.boot.qemu"] === "1";
  const version = properties["ro.build.version.release"];
  const device = {
    id: serial,
    platform: "android" as const,
    booted: true,
    physical: !emulator,
    version: version ? `Android ${version}` : "Android",
  };
  const base = {
    id: serial,
    platform: "android" as const,
    model,
    abi,
    serial,
    state: "running" as const,
    authorized: true,
    busy: false,
    blockers: [],
  };
  if (emulator) {
    if (!EMULATOR_SERIAL.test(serial)) return;
    const avd = yield* runningAvdName(run, serial);
    if (!avd) return;
    return {
      transportId,
      device: { ...device, name: avd },
      row: {
        ...base,
        name: avd,
        kind: "emulator",
        provider: "avd",
        transport: "emulator",
        locked: false,
        avd,
        resourceId: avdResourceId(host, avd),
      },
    };
  }
  const transport = /:\d+$|_adb-tls-connect\._tcp\.?$/.test(serial) ? "wifi" : "usb";
  const identity = identifyPhysicalDevice({
    transport,
    serial,
    transportId,
    model,
    state: "device",
    properties: { ...properties, transportId },
  });
  if (!identity) return;
  const policy = yield* shell("dumpsys", "window", "policy");
  const locked = lockState(policy.stdout);
  if (policy.code !== 0 || locked === undefined) return;
  return {
    transportId,
    device: { ...device, name: model },
    row: {
      ...base,
      ...identity,
      name: model,
      kind: "physical",
      provider: "adb",
      transport,
      locked,
    },
  };
});

export function reconcileMobileRoutes(routes: readonly MobileRoute[], options: MobileDiscovery) {
  const rows = routes.map(({ row }) => row);
  const shares = options.shares;
  const snapshot = shares?.snapshot();
  if (shares && snapshot) return shares.registry.reconcile(rows, snapshot);
  return rows.map((row) =>
    row.kind !== "physical"
      ? row
      : {
          ...row,
          busy: true,
          blockers: [...row.blockers, "reservation_unreconciled"],
        },
  );
}

/** Never use the panel's last-known list for acquisition. A probe of one live
 * route deliberately does not enumerate stopped AVDs or touch another phone. */
export const discoverMobile = Effect.fn("DeviceHubOperations.discoverMobile")(function* (
  ready: DeviceHostReady & { hostId: string },
  host: string,
  platform: DevicePlatform,
  options: MobileDiscovery,
  probe?: string,
  otherPhones?: ReadonlyMap<string, MobileRoute>,
) {
  const routes: MobileRoute[] = [];
  const listed = platform === "ios" || !probe ? yield* ready.devices.list : undefined;
  let complete = !listed?.incompletePlatforms?.includes(platform);
  if (platform === "ios") {
    const runtime = options.runtimeBuild;
    // This is the authenticated operations provider's id, not a settings
    // host id. A normal CoreSimulator list is not a Harbor inventory.
    const simulator: DeviceOperations & {
      readonly id?: string;
      agentFolder?(id: string): string | undefined;
    } = ready.devices;
    if (simulator.id !== "x86sim:local" || !runtime || !simulator.agentFolder)
      return { routes, complete: false };
    for (const device of listed!.devices) {
      if (device.platform !== "ios" || device.physical) continue;
      const { id, name } = device;
      const transportId = simulator.agentFolder(id);
      if (!transportId) return { routes: [], complete: false };
      routes.push({
        transportId,
        device,
        row: {
          id,
          name,
          model: name,
          resourceId: `x86sim:${host}:${id}`,
          platform,
          kind: "simulator",
          provider: "x86sim",
          transport: "x86sim",
          abi: "x86_64",
          udid: id,
          runtime,
          authorized: true,
          locked: false,
          busy: false,
          blockers: [],
          state: device.booted ? "running" : "stopped",
        },
      });
    }
    return { routes, complete };
  }
  const adb = yield* ready.run("adb", ["devices", "-l"], { timeoutMs: 5000 });
  if (adb.code !== 0 || !/^List of devices attached/m.test(adb.stdout))
    return { routes, complete: false };
  const workers = options.workerAvds?.get(host);
  if (listed?.androidDiscoveryIncomplete) complete = false;
  let workerMayOwnAvd = false;
  const seen = new Set<number>();
  for (const line of adb.stdout.split(/\r?\n/)) {
    const [serial, state, ...fields] = line.trim().split(/\s+/);
    if (!serial || line.startsWith("List of devices attached")) continue;
    if (workerSerial(host, serial)) {
      // The hub may have missed a worker that appeared after its snapshot.
      // Never infer that the managed AVD is stopped from its absence alone.
      if (listed) {
        const worker = listed.devices.find((d) => d.id === serial && d.booted && !d.physical);
        if (!worker?.name || worker.name === serial || worker.name === NOMAD_AVD)
          workerMayOwnAvd = true;
      }
      continue;
    }
    const transportId = Number(fields.find((f) => f.startsWith("transport_id:"))?.slice(13));
    if (probe && serial !== probe) {
      // Reconcile global reservations without running shell commands on another
      // phone. Only carry its verified identity while the same route is live.
      const peer = otherPhones?.get(serial);
      if (peer && state === "device" && peer.transportId === transportId) {
        if (seen.has(transportId)) complete = false;
        seen.add(transportId);
        routes.push(peer);
      }
      continue;
    }
    const route =
      state === "device" && !seen.has(transportId)
        ? yield* runningAndroid(ready.run, host, serial, transportId)
        : undefined;
    if (!route) {
      complete = false;
      continue;
    }
    seen.add(transportId);
    if (route.row.provider !== "avd" || !workers?.has(route.row.avd)) routes.push(route);
  }
  const stopped = listed?.devices.filter(
    (d) =>
      d.platform === "android" &&
      !d.physical &&
      !d.booted &&
      !workers?.has(d.name) &&
      !routes.some(({ row }) => row.provider === "avd" && row.avd === d.name),
  );
  if (stopped?.length) {
    const profiles = yield* ready.run(ready.nodePath, ["-e", listAvdProfiles], {
      timeoutMs: 10000,
    });
    if (profiles.code !== 0) return { routes, complete: false };
    const nomad = host.toLowerCase() === "nomad";
    const managed = nomad
      ? stopped.find((device) => device.id === NOMAD_AVD && device.name === NOMAD_AVD)
      : undefined;
    const pinned =
      managed &&
      !workerMayOwnAvd &&
      !routes.some(({ row }) => row.id === `emulator-${NOMAD_PORT}`) &&
      (yield* nomadUnitPinned(ready.run));
    const blocks = profiles.stdout.split(/^\s*-{3,}\s*$/m);
    for (const device of stopped) {
      const avd = device.name;
      const profile = blocks.find((block) => /^\s*Name:\s*(.+)$/m.exec(block)?.[1]?.trim() === avd);
      const abi = profile && /(?:Tag\/ABI|ABI):\s*(?:[^/\s]+\/)?([^\s/]+)/.exec(profile)?.[1];
      const model = profile && /^\s*Device:\s*(.+)$/m.exec(profile)?.[1]?.trim();
      if (!abi || !model) {
        complete = false;
        continue;
      }
      routes.push({
        device,
        row: {
          id: device.id,
          name: avd,
          avd,
          platform,
          kind: "emulator",
          provider: "avd",
          transport: "emulator",
          serial: null,
          resourceId: avdResourceId(host, avd),
          model,
          abi,
          state: "stopped",
          authorized: true,
          locked: false,
          busy: false,
          blockers: nomad && (!pinned || device !== managed) ? ["worker_port_reserved"] : [],
        },
      });
    }
  }
  return { routes, complete };
});

/** Device operations for a host that runs expo-device-hub at `origin`. */
export const makeDeviceHubOperations = (options: {
  readonly hostId: DeviceHostId;
  readonly origin: string;
  readonly token?: string | undefined;
  readonly http: HttpClient.HttpClient;
  readonly run: DeviceHostReady["run"];
  readonly platformAvailable: (platform: DevicePlatform) => Effect.Effect<boolean>;
  /** Gates listing AVDs, which the hub does not report until they boot. Phones need only adb. */
  readonly avdsAvailable?: Effect.Effect<boolean>;
}): DeviceOperations => {
  const { hostId, origin, run } = options;
  const { token } = options;
  const httpClient = (
    token === undefined
      ? options.http
      : options.http.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(token)))
  ).pipe(HttpClient.withScope);

  const fetchJson = Effect.fn("DeviceHubOperations.fetchJson")(function* <A, I>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
  ) {
    return yield* httpClient
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.scoped,
      );
  });

  const hubJson = <A, I>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
    operation: string,
    timeout: Duration.Input = Duration.seconds(15),
  ) =>
    fetchJson(request, schema).pipe(
      Effect.timeout(timeout),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "request_failed", cause }),
      ),
    );

  const postJson = (path: string, body: Record<string, string>, operation: string) =>
    HttpClientRequest.post(`${origin}${path}`).pipe(
      HttpClientRequest.bodyJson(body),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation, reason: "invalid_payload", cause }),
      ),
    );

  // Booting alone does not attach a serve-sim helper; the grid start does both
  // and is idempotent for a booted simulator.
  const attachIosStream = (udid: string, operation: string) =>
    postJson(`${vendorPrefix("ios")}/grid/api/start`, { udid }, operation).pipe(
      Effect.flatMap((request) => hubJson(request, HubActionResult, "attach stream", BOOT_TIMEOUT)),
    );

  // Mirrors the hub's own adb discovery for when it skips it.
  const listAdbDevices = Effect.gen(function* () {
    const listed = yield* run("adb", ["devices", "-l"]);
    if (listed.code !== 0) return undefined;
    const entries = listed.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/));
    // This fallback precedes mobile inventory filtering. Resolve SSH aliases
    // before sending even a read-only command to a possible worker.
    let hiddenWorkers = false;
    if (entries.some(([serial]) => serial && workerSerial("nomad", serial))) {
      const owner = yield* mobileHostId(hostId, run).pipe(Effect.option);
      if (Option.isNone(owner)) return undefined;
      hiddenWorkers = owner.value.toLowerCase() === "nomad";
    }
    const serials = entries.flatMap(([serial, state]) =>
      serial && state === "device" && !(hiddenWorkers && workerSerial("nomad", serial))
        ? [serial]
        : [],
    );
    const devices = yield* Effect.forEach(serials, (serial) =>
      Effect.gen(function* () {
        const getprop = yield* run("adb", ["-s", serial, "shell", "getprop"]);
        const props = parseProperties(getprop.stdout);
        const emulator = props["ro.kernel.qemu"] === "1" || props["ro.boot.qemu"] === "1";
        const avdName = emulator
          ? (yield* run("adb", ["-s", serial, "emu", "avd", "name"])).stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line && line !== "OK" && !line.startsWith("KO"))
          : undefined;
        const model = props["ro.product.model"];
        const manufacturer = props["ro.product.manufacturer"];
        const release = props["ro.build.version.release"];
        return {
          id: serial,
          name: emulator
            ? (avdName ?? serial)
            : model
              ? [manufacturer, model].filter(Boolean).join(" ")
              : serial,
          platform: "android",
          version: release
            ? `Android ${/^\d+$/.test(release) ? `${release}.0` : release}`
            : "Android",
          booted: true,
          physical: !emulator,
        } satisfies HostDevice;
      }),
    );
    return { devices, hiddenWorkers };
  });

  const list: DeviceOperations["list"] = Effect.gen(function* () {
    const listed = yield* fetchJson(
      HttpClientRequest.get(`${origin}/api/devices`),
      HubDeviceList,
    ).pipe(
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation: "list", reason: "request_failed", cause }),
      ),
      Effect.timeoutOption(Duration.seconds(LIST_TIMEOUT_SECONDS)),
    );
    if (Option.isNone(listed)) {
      return {
        devices: [],
        detail: `The device hub did not answer within ${LIST_TIMEOUT_SECONDS} seconds.`,
        incompletePlatforms: yield* Effect.filter(["ios", "android"] as const, (platform) =>
          options.platformAvailable(platform),
        ),
      };
    }
    const hubList = listed.value;
    const devices: Array<HostDevice> = [...hubList.simulators, ...hubList.emulators];
    const androidAvailable = yield* options.platformAvailable("android");
    const avdsAvailable =
      androidAvailable && (yield* options.avdsAvailable ?? Effect.succeed(true));
    const warnings = hubList.errors?.filter(
      (error) =>
        // The host summary already explains a missing Android SDK; the hub's failed probes are noise.
        !(!androidAvailable && error.message.startsWith("[android-utils] ")) &&
        // Without emulator tooling, avdmanager is expected to be missing.
        !(!avdsAvailable && error.message.startsWith(AVDMANAGER_LIST_FAILED)) &&
        // CoreSimulator can retain deleted devices; their optional usage timestamps are absent.
        !(
          error.message.startsWith("[apple-utils] Failed to read CoreSimulator plist at ") &&
          /\/CoreSimulator\/Devices\/[^/]+\/device\.plist:$/.test(error.message) &&
          /(?:^Error:\s*ENOENT:|\bcode:\s*['"]ENOENT['"])/.test(error.error ?? "")
        ),
    );
    const details =
      warnings?.map((error) => {
        const head = errorHead(error.error ?? "");
        return boundDiagnostics(head ? `${error.message} ${head}` : error.message);
      }) ?? [];
    let androidDiscoveryIncomplete = false;
    if (androidAvailable) {
      if (hubList.errors?.some((error) => error.message.startsWith(AVDMANAGER_LIST_FAILED))) {
        const adbDevices = yield* listAdbDevices;
        if (adbDevices === undefined) {
          androidDiscoveryIncomplete = true;
          details.push("Could not list Android devices (adb devices -l).");
        } else {
          devices.push(...adbDevices.devices);
          // -list-avds includes running AVDs. Without worker names it cannot
          // distinguish a stopped profile from one already on a reserved port.
          if (avdsAvailable && adbDevices.hiddenWorkers) {
            androidDiscoveryIncomplete = true;
            details.push("Cannot identify stopped AVDs while worker names are unavailable.");
          }
        }
      }
    }
    if (avdsAvailable && !androidDiscoveryIncomplete) {
      const avds = yield* run("emulator", ["-list-avds"]);
      // Discovered devices stay listed; the AVDs that could not be listed are a warning.
      if (avds.code !== 0) {
        androidDiscoveryIncomplete = true;
        details.push(
          `Could not list Android virtual devices (emulator -list-avds, exit code ${avds.code}). Discovered devices remain available.`,
        );
      }
      for (const name of (avds.code === 0 ? avds.stdout : "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)) {
        if (!devices.some((device) => device.platform === "android" && device.name === name)) {
          devices.push({
            id: name,
            name,
            platform: "android",
            version: "Android",
            booted: false,
            physical: false,
          });
        }
      }
    }
    const simulatorsUnlisted =
      hubList.simulators.length === 0 &&
      (hubList.errors ?? []).some((error) => SIMULATOR_LIST_FAILED.test(error.message));
    return {
      devices,
      detail: details.join("\n") || undefined,
      androidDiscoveryIncomplete,
      ...(simulatorsUnlisted ? { incompletePlatforms: ["ios"] as const } : {}),
    };
  }).pipe(Effect.withSpan("DeviceHubOperations.list"));

  // The hub rejects a shutdown once `adb emu kill` has no serial left, as on a retry after an
  // exit that outlasted the request. Like the hub, count an emulator as off once adb no longer
  // lists its serial in any state.
  const emulatorExited = (serial: string, timeoutMs = Duration.toMillis(ADB_DEVICES_TIMEOUT)) =>
    EMULATOR_SERIAL.test(serial) && timeoutMs > 0
      ? run("adb", ["devices"], { timeoutMs }).pipe(
          Effect.map(
            ({ code, stdout }) =>
              code === 0 &&
              !stdout.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === serial),
          ),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);

  const emulatorExitedDuringBoot = (
    device: HostDevice,
    serial: string,
    stage: string,
    cause: unknown,
  ) =>
    new DeviceBootError({
      hostId,
      deviceId: device.id,
      reason: "launch_failed",
      diagnostics: boundDiagnostics(
        `The emulator process for "${device.name}" (${serial}) exited ${stage}.`,
      ),
      cause,
    });

  // Require two omissions separated by a poll interval so a brief adb transport blip is not misread
  // as a process exit (an external adb server restart can still briefly return empty lists).
  // Callers reserve ANDROID_EXIT_CONFIRM_RESERVE_MS inside deadlineMs so exit checks stay within budget.
  const confirmEmulatorExited = Effect.fn("DeviceHubOperations.confirmEmulatorExited")(function* (
    serial: string,
    deadlineMs: number,
  ) {
    const probeTimeoutMs = Duration.toMillis(ANDROID_EXIT_PROBE_TIMEOUT);
    const firstBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
    if (!(yield* emulatorExited(serial, firstBudgetMs))) return false;
    if (
      deadlineMs - (yield* Clock.currentTimeMillis) <=
      Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL)
    ) {
      return false;
    }
    yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
    const secondBudgetMs = Math.min(probeTimeoutMs, deadlineMs - (yield* Clock.currentTimeMillis));
    return yield* emulatorExited(serial, secondBudgetMs);
  });

  // Returns true once sys.boot_completed=1, false if a slow boot outlasts the deadline (so boot
  // degrades to opening), and fails with DeviceBootError only when the emulator is confirmed gone.
  const waitForAndroidBootCompleted = Effect.fn("DeviceHubOperations.waitForAndroidBootCompleted")(
    function* (device: HostDevice, serial: string, deadlineMs: number) {
      const probeDeadlineMs = deadlineMs - ANDROID_EXIT_CONFIRM_RESERVE_MS;
      while (true) {
        const remainingMs = probeDeadlineMs - (yield* Clock.currentTimeMillis);
        if (remainingMs <= 0) {
          yield* Effect.logWarning("Timed out waiting for Android boot completion", {
            hostId,
            serial,
          });
          return false;
        }
        const probe = yield* run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
          timeoutMs: Math.min(Duration.toMillis(ADB_DEVICES_TIMEOUT), remainingMs),
        });
        if (probe.code === 0 && probe.stdout.trim() === "1") return true;
        if (probe.code !== 0 && (yield* confirmEmulatorExited(serial, deadlineMs))) {
          return yield* emulatorExitedDuringBoot(device, serial, "before finishing boot", probe);
        }
        if (
          probeDeadlineMs - (yield* Clock.currentTimeMillis) <=
          Duration.toMillis(ANDROID_BOOT_POLL_INTERVAL)
        ) {
          yield* Effect.logWarning("Timed out waiting for Android boot completion", {
            hostId,
            serial,
          });
          return false;
        }
        yield* Effect.sleep(ANDROID_BOOT_POLL_INTERVAL);
      }
    },
  );

  // serve-emu starts its capture session lazily on /health and returns 200 once streaming.
  // Video/HTTP failures degrade so agent-only flows and Reconnect still work; a confirmed
  // emulator exit fails so boot does not return a gone serial.
  const warmAndroidStream = Effect.fn("DeviceHubOperations.warmAndroidStream")(function* (
    device: HostDevice,
    serial: string,
    deadlineMs: number,
  ) {
    const probeDeadlineMs = deadlineMs - ANDROID_EXIT_CONFIRM_RESERVE_MS;
    let startupFailures = 0;
    while (true) {
      const remainingMs = probeDeadlineMs - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) {
        yield* Effect.logWarning("Android stream warm-up timed out", { hostId, serial });
        return;
      }
      const attempt = yield* httpClient
        .execute(
          HttpClientRequest.get(
            `${origin}${vendorPrefix("android")}/health?device=${encodeURIComponent(serial)}`,
          ),
        )
        .pipe(
          Effect.flatMap((res) =>
            HttpClientResponse.schemaBodyJson(ServeEmuHealth)(res).pipe(
              Effect.option,
              Effect.map((body) => ({ status: res.status, body })),
            ),
          ),
          Effect.scoped,
          Effect.timeout(Duration.millis(remainingMs)),
          Effect.result,
        );
      if (attempt._tag === "Failure") {
        if (yield* confirmEmulatorExited(serial, deadlineMs)) {
          return yield* emulatorExitedDuringBoot(
            device,
            serial,
            "during stream warm-up",
            attempt.failure,
          );
        }
        yield* Effect.logWarning("Android stream warm-up request failed", {
          hostId,
          serial,
          reason: Cause.isTimeoutError(attempt.failure) ? "timeout" : "request_failed",
        });
        return;
      }
      const response = attempt.success;
      const body = Option.getOrUndefined(response.body);
      if (
        response.status >= 200 &&
        response.status < 300 &&
        body !== undefined &&
        body.ok &&
        (body.status === undefined || body.status === "streaming")
      ) {
        return;
      }
      if (response.status !== 503) {
        yield* Effect.logWarning("Android stream warm-up returned an unexpected response", {
          hostId,
          serial,
          status: response.status,
        });
        return;
      }
      if (yield* confirmEmulatorExited(serial, deadlineMs)) {
        return yield* emulatorExitedDuringBoot(
          device,
          serial,
          "during stream warm-up",
          body ?? { status: response.status },
        );
      }
      const coolingDown = SERVE_EMU_COOLING_DOWN.test(body?.error ?? "");
      if (!coolingDown && ++startupFailures >= ANDROID_MAX_WARMUP_FAILURES) {
        yield* Effect.logWarning("Android stream warm-up did not become ready", {
          hostId,
          serial,
          status: response.status,
        });
        return;
      }
      if (
        probeDeadlineMs - (yield* Clock.currentTimeMillis) <=
        Duration.toMillis(ANDROID_STREAM_POLL_INTERVAL)
      ) {
        yield* Effect.logWarning("Android stream warm-up timed out", { hostId, serial });
        return;
      }
      yield* Effect.sleep(ANDROID_STREAM_POLL_INTERVAL);
    }
  });

  const bootId = Effect.fn("DeviceHubOperations.bootId")(function* (device: HostDevice) {
    if (device.platform === "android" && !device.physical) {
      const owner = yield* mobileHostId(hostId, run).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: "launch_failed",
              cause,
            }),
        ),
      );
      yield* checkEmulatorBoot(owner, device.id);
      if (owner.toLowerCase() === "nomad") {
        const serial = `emulator-${NOMAD_PORT}`;
        const failed = (cause: unknown) =>
          new DeviceBootError({ hostId, deviceId: device.id, reason: "launch_failed", cause });
        if (device.name !== NOMAD_AVD || !(yield* nomadUnitPinned(run)))
          return yield* failed("worker_port_reserved");
        const start = yield* run("systemctl", ["--user", "start", NOMAD_UNIT], {
          timeoutMs: 10000,
        });
        if (start.code !== 0) return yield* failed("mobile_emulator_start_failed");
        const online = yield* run("adb", ["-s", serial, "wait-for-device"], {
          timeoutMs: Duration.toMillis(BOOT_TIMEOUT),
        });
        if (online.code !== 0 || (yield* runningAvdName(run, serial)) !== NOMAD_AVD)
          return yield* failed("mobile_emulator_identity_unconfirmed");
        return serial;
      }
    }
    const result = yield* postJson(
      "/api/devices/boot",
      { platform: device.platform, id: device.id, name: device.name },
      "boot",
    ).pipe(Effect.flatMap((request) => hubJson(request, HubActionResult, "boot", BOOT_TIMEOUT)));
    if (!result.ok) {
      // Keep the hub's launch command and nested failure available to agents for recovery.
      const diagnostics = [
        result.error,
        ...(result.errors ?? []).flatMap((error) => [error.message, error.error]),
      ]
        .filter((text) => text?.trim())
        .join("\n\n");
      return yield* new DeviceBootError({
        hostId,
        deviceId: device.id,
        reason: /insufficient.*(?:disk|space)|not enough.*(?:disk|space)|no space left/i.test(
          diagnostics,
        )
          ? "disk_space"
          : /timed? out|timeout/i.test(diagnostics)
            ? "timeout"
            : "launch_failed",
        ...(diagnostics ? { diagnostics: boundDiagnostics(diagnostics) } : {}),
        cause: result,
      });
    }
    return result.serial ?? result.id ?? device.id;
  });

  const boot: DeviceOperations["boot"] = Effect.fn("DeviceHubOperations.boot")(function* (device) {
    const bootedId = yield* bootId(device);
    if (device.platform === "ios") {
      yield* attachIosStream(device.id, "boot");
    } else if (
      device.platform === "android" &&
      !device.physical &&
      EMULATOR_SERIAL.test(bootedId)
    ) {
      const bootDeadlineMs =
        (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_BOOT_COMPLETED_TIMEOUT);
      const bootCompleted = yield* waitForAndroidBootCompleted(device, bootedId, bootDeadlineMs);
      if (bootCompleted) {
        const warmupDeadlineMs =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(ANDROID_BOOT_WARMUP_TIMEOUT);
        yield* warmAndroidStream(device, bootedId, warmupDeadlineMs);
      }
    }
    return bootedId;
  });

  const attach: DeviceOperations["attach"] = (device) =>
    device.platform === "ios"
      ? attachIosStream(device.id, "open").pipe(Effect.asVoid)
      : Effect.void;

  const shutdown: DeviceOperations["shutdown"] = Effect.fn("DeviceHubOperations.shutdown")(
    function* (device) {
      const postShutdown = (path: string, body: Record<string, string>, timeout?: Duration.Input) =>
        postJson(path, body, "shutdown").pipe(
          Effect.flatMap((request) => hubJson(request, HubActionResult, "shutdown", timeout)),
          Effect.flatMap((result) =>
            result.ok
              ? Effect.void
              : Effect.fail(
                  new DeviceOperationError({
                    operation: "shutdown",
                    reason: "hub_rejected",
                    cause: result,
                  }),
                ),
          ),
        );
      // serve-sim's shutdown closes its in-process capture session before it
      // runs `simctl shutdown`; the hub's generic shutdown can leave that
      // session cached across a reboot. serve-sim runs simctl bare, though, so
      // a simulator that is already off fails there.
      yield* device.platform === "ios"
        ? postShutdown(`${vendorPrefix("ios")}/grid/api/shutdown`, { udid: device.id }).pipe(
            Effect.catch((cause) =>
              list.pipe(
                Effect.flatMap(({ devices }) =>
                  devices.find((candidate) => candidate.id === device.id)?.booted === false
                    ? Effect.logInfo("iOS simulator was already shut down", { deviceId: device.id })
                    : Effect.fail(cause),
                ),
              ),
            ),
          )
        : postShutdown(
            "/api/devices/shutdown",
            { platform: device.platform, id: device.id },
            ANDROID_SHUTDOWN_TIMEOUT,
          ).pipe(
            Effect.catch((cause) =>
              emulatorExited(device.id).pipe(
                Effect.flatMap((exited) =>
                  exited
                    ? Effect.logInfo("Android emulator has exited", {
                        deviceId: device.id,
                      })
                    : Effect.fail(cause),
                ),
              ),
            ),
          );
    },
  );

  const defaultDisplayScreenshot = Effect.fn("DeviceHubOperations.defaultDisplayScreenshot")(
    function* (udid: string) {
      const capture = yield* run("sh", ["-c", DEFAULT_DISPLAY_SCREENSHOT, "sh", udid], {
        timeoutMs: Duration.toMillis(SCREENSHOT_TIMEOUT),
        maxOutputBytes: 64 * 1024 * 1024,
      });
      if (capture.code !== 0) {
        return yield* new DeviceOperationError({
          operation: "screenshot",
          reason: "command_failed",
          exitCode: capture.code,
          cause: capture.stderr.trim(),
        });
      }
      return new Uint8Array(Buffer.from(capture.stdout, "base64"));
    },
  );

  const screenshot: DeviceOperations["screenshot"] = (device) =>
    httpClient
      .execute(
        HttpClientRequest.post(
          `${origin}${vendorPrefix(device.platform)}/api/screenshot?device=${encodeURIComponent(device.id)}`,
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        Effect.scoped,
        Effect.timeout(SCREENSHOT_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "screenshot",
              reason:
                HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
                  ? "hub_rejected"
                  : "request_failed",
              cause,
            }),
        ),
        Effect.catchIf(
          (error) =>
            device.platform === "ios" &&
            runsOnXcode26Runtime(device.version) &&
            error.reason === "hub_rejected",
          () => defaultDisplayScreenshot(device.id),
        ),
        Effect.withSpan("DeviceHubOperations.screenshot"),
      );

  return { list, boot, attach, shutdown, screenshot };
};
