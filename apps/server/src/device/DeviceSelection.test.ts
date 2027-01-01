// @effect-diagnostics-next-line nodeBuiltinImport:off - Exercises real launcher processes and the PID-bearing lease child protocol.
import * as NodeChildProcess from "node:child_process";
import * as FileSystem from "effect/FileSystem";
import * as NodeUtil from "node:util";
// @effect-diagnostics-next-line nodeBuiltinImport:off - PassThrough reproduces stdin EOF and split stdout receipts from the lease holder.
import * as NodeStream from "node:stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DeviceOperationError,
  DeviceToolOpenInput,
  DeviceToolOpenResult,
  ThreadId,
  type DevicePlatform,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect, it } from "@effect/vitest";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  makeAndroidShareReservations,
  type AndroidShareSnapshot,
} from "./AndroidShareReservation.ts";
import { bindAgentDeviceLauncher, pruneAgentDeviceLaunchers } from "./AgentDeviceShim.ts";
import {
  makeFragpipe,
  makeWithHosts,
  packagedFragpipe,
  type AgentDeviceLaunchers,
} from "./DeviceService.ts";
import { makeDeviceHubOperations, type MobileRoute } from "./DeviceHubOperations.ts";

const binary = `/nix/store/${"a".repeat(32)}-fragpipe-1/bin/fragpipe`;
const threadId = ThreadId.make("one");
const second = ThreadId.make("two");
const udid = "01234567-89ab-cdef-0123-456789abcdef";
const managedAvd = "canix-pixel7-api35";
const disconnected = { code: "device_disconnected", retryable: true, sessionEnded: true };
const isOpenInput = Schema.is(DeviceToolOpenInput);
const isOpenResult = Schema.is(DeviceToolOpenResult);
const settings = {
  getSettings: Effect.succeed({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
} as unknown as typeof ServerSettingsService.Service;

const deviceHome = Context.Reference<string>("test/deviceHome", {
  defaultValue: () => {
    throw new Error("Missing scoped device home");
  },
});

function run<A, E>(test: Effect.Effect<A, E, Effect.Services<ReturnType<typeof makeWithHosts>>>) {
  return test.pipe(
    Effect.provideService(ServerSettingsService, settings),
    Effect.provide(NodeCrypto.layerDigest),
    Effect.provideServiceEffect(
      deviceHome,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectoryScoped({ prefix: "mobile-inventory-" });
      }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
    ),
    Effect.scoped,
    Effect.timeout(3000),
  );
}

// Model the process boundary, including the holder's open stdin and independent
// stdout/exit events. No per-test replacement of the actual acquisition code.
function cli() {
  const held = new Map<string, NodeStream.PassThrough>();
  const released = Promise.withResolvers<string>();
  const inventories: {
    hostId: string;
    revision: number;
    complete: boolean;
    devices: MobileRoute["row"][];
  }[] = [];
  const calls: string[][] = [];
  const events: string[] = [];
  const start: NonNullable<Parameters<typeof makeFragpipe>[1]> = (path, args, { cwd }) => {
    expect(path).toBe(binary);
    calls.push(args);
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const child = Object.assign(new NodeChildProcess.ChildProcess(), {
      pid: 1234,
      stdin,
      stdout,
      stderr: new NodeStream.PassThrough(),
    });
    const emit = (value: object) => stdout.write(`${JSON.stringify({ schema: 1, ...value })}\n`);
    const exit = (code: number) => {
      stdout.end();
      child.emit("exit", code);
      child.emit("close", code);
    };
    if (args[0] === "mobile-target") {
      expect(cwd).toBe("/project");
      stdin.once("data", (text) => {
        const inventory = JSON.parse(text.toString());
        inventories.push(inventory);
        const row = inventory.devices[0];
        const code = !inventory.complete
          ? "inventory_incomplete"
          : !row
            ? "unavailable"
            : row.busy
              ? "device_busy"
              : row.locked
                ? "device_locked"
                : row.blockers.length
                  ? "unavailable"
                  : null;
        emit(
          code
            ? { action: "error", code }
            : {
                action: row.state === "stopped" ? "boot" : "use",
                hostId: inventory.hostId,
                revision: inventory.revision,
                deviceId: row.id,
                resourceId: row.resourceId,
                bootTimeoutSeconds: 30,
              },
        );
        exit(code ? 4 : 0);
      });
    } else {
      const key = args[3]!;
      expect(args).toEqual(["mobile-lease", "hold", "--resource-id", key, "--json"]);
      queueMicrotask(() => {
        if (held.has(key)) {
          emit({ status: "error", code: "device_busy" });
          exit(4);
          return;
        }
        held.set(key, stdout);
        events.push(`hold:${key}`);
        emit({ status: "acquired", resourceId: key, pid: 1234 });
        stdin.once("finish", () => {
          expect(stdin.readableLength).toBe(0);
          held.delete(key);
          events.push(`release:${key}`);
          exit(0);
          // Notify the test after the service's close handlers have drained.
          setImmediate(() => released.resolve(key));
        });
      });
    }
    return child;
  };
  return {
    start,
    calls,
    inventories,
    events,
    held,
    released: Effect.promise(() => released.promise),
  };
}

function machine(id = "atlas", platform: DevicePlatform = "android") {
  const state = {
    owner: id,
    shutdown: Effect.void,
    shutdowns: 0,
    serial: "",
    avd: "Pixel",
    transport: 7,
    status: "device",
    locked: false,
    hardware: "USB42",
    peer: "",
    peerProbes: 0,
    hub: "ready",
    boots: 0,
    boot: Effect.void,
    shot: Effect.succeed(new Uint8Array()),
    folder: "device-a64-1",
    generation: new AbortController(),
  };
  const platformAvailability = (p: DevicePlatform) =>
    Effect.succeed({ platform: p, available: p === platform });
  const devices = {
    ...(platform === "ios" && {
      id: "x86sim:local",
      disconnected: state.generation.signal,
      agentFolder: (id: string) => (id === udid ? state.folder : undefined),
    }),
    list: Effect.gen(function* () {
      if (state.hub !== "ready")
        return yield* new DeviceOperationError({
          operation: "list",
          reason: "hub_rejected",
          cause: state.hub,
        });
      return {
        devices: [
          {
            id: platform === "ios" ? udid : state.serial || state.avd,
            name: platform === "ios" ? "iPhone 15" : state.avd,
            booted: !!state.serial,
            version: "test",
            physical: false,
            platform,
          },
        ],
        detail: undefined,
      };
    }),
    boot: () =>
      Effect.gen(function* () {
        state.boots++;
        yield* state.boot;
        state.serial = platform === "ios" ? udid : "emulator-5562";
        return state.serial;
      }),
    attach: () => Effect.void,
    shutdown: () =>
      Effect.gen(function* () {
        state.shutdowns++;
        state.serial = "";
        yield* state.shutdown;
      }),
    screenshot: () => state.shot,
  };
  const ready = {
    devices,
    hub: { origin: "http://localhost", token: "test" },
    nodePath: "node",
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    agentDevice:
      platform === "ios"
        ? null
        : {
            entryPath: "test",
            baseUrl: "http://localhost",
            token: "test",
            adbGuardDir: "/daemon/guard",
          },
    upstream: () => Effect.succeed(null),
    run: (command: string, args: readonly string[]) =>
      Effect.gen(function* () {
        const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
        if (command === "hostname") return ok(state.owner);
        if (command === "sh") return ok("");
        if (command === "node" && args[0] === "--experimental-sqlite") {
          const home = yield* deviceHome;
          const result = NodeChildProcess.spawnSync(process.execPath, args, {
            env: { HOME: home, USERPROFILE: home },
            encoding: "utf8",
          });
          return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
        }
        if (command === "node")
          return ok(`Name: ${state.avd}\nDevice: Pixel\nTag/ABI: default/x86_64\n`);
        if (args[0] === "devices")
          return ok(
            "List of devices attached\n" +
              (state.serial
                ? `${state.serial} ${state.status} transport_id:${state.transport}\n`
                : "") +
              state.peer,
          );
        if (args[2] === "emu") return ok(`${state.avd}\nOK\n`);
        if (args[1] === "8" && state.peer) {
          state.peerProbes++;
          return ok(
            args[3] === "dumpsys"
              ? "isKeyguardShowing=false"
              : "[ro.serialno]: [USB88]\n[ro.product.model]: [Pixel]\n[ro.product.cpu.abi]: [x86_64]",
          );
        }
        expect(args.slice(0, 3)).toEqual(["-t", String(state.transport), "shell"]);
        if (args[3] === "dumpsys") return ok(`isKeyguardShowing=${state.locked}`);
        return ok(
          `[ro.kernel.qemu]: [${state.serial.startsWith("emulator-") ? 1 : 0}]\n` +
            `[ro.serialno]: [${state.hardware}]\n[ro.product.model]: [Pixel]\n[ro.product.cpu.abi]: [x86_64]`,
        );
      }),
  };
  const host = {
    id,
    label: id,
    platformAvailability,
    summary: Effect.succeed({
      id,
      label: id,
      kind: id === "local" ? ("local" as const) : ("ssh" as const),
      platforms: [{ platform, available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    }),
    current: Effect.succeed(ready),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => Effect.succeed(ready),
    stop: Effect.void,
    stopAgent: Effect.void,
  };
  return { host, state, ready };
}

function fixture(...machines: ReturnType<typeof machine>[]) {
  const proc = cli();
  const hosts = new Map(machines.map(({ host }) => [host.id, host]));
  const revoked = new AbortController();
  const signals: AbortSignal[] = [];
  const boundTargets = new Map<string, readonly string[]>();
  const launchers: AgentDeviceLaunchers = {
    bind: ({ backend, session, targetArgs }) =>
      Effect.sync(() => {
        boundTargets.set(session, targetArgs);
        if (backend) signals.push(backend.signal);
        return `/launcher/${session}`;
      }),
    prune: (live) =>
      Effect.sync(() => {
        if (!live.size) proc.events.push("prune");
      }),
    release: () =>
      Effect.sync(() => {
        proc.events.push("close");
      }),
  };
  const shares = {
    registry: makeAndroidShareReservations(makeFragpipe(binary, proc.start).hold),
    snapshot: (): readonly AndroidShareSnapshot[] | null => [],
    revoked: () => revoked.signal,
  };
  const options = {
    fragpipeBin: binary,
    start: proc.start,
    runtimeBuild: "23A1",
    shares,
    pollMs: 5,
  };
  const make = () =>
    makeWithHosts(hosts, undefined, () => Effect.succeed("/config"), undefined, launchers, options);
  return { ...proc, make, signals, revoked, shares, launchers, hosts, boundTargets };
}

const request = (hostId = "atlas") => ({
  threadId,
  hostId,
  workspaceRoot: "/project",
  selection: { policy: "fragpipe" as const },
});

it.live("releases a failed x86Sim launcher before retrying the listed UDID", () =>
  run(
    Effect.gen(function* () {
      const simulator = machine("x86sim:local", "ios");
      simulator.state.serial = udid;
      const f = fixture(simulator);
      let fail = true;
      const service = yield* makeWithHosts(
        f.hosts,
        undefined,
        () => Effect.die("Simulator must not use stock daemon credentials"),
        undefined,
        {
          ...f.launchers,
          bind: (input) =>
            fail
              ? Effect.fail(
                  new DeviceOperationError({
                    operation: "mobile",
                    reason: "request_failed",
                    cause: "bind failed",
                  }),
                )
              : f.launchers.bind(input),
        },
        { fragpipeBin: binary, start: f.start, runtimeBuild: "23A1" },
      );
      const input = {
        ...request(simulator.host.id),
        selection: { policy: "fragpipe" as const, simulator: udid },
      };
      expect(yield* service.openSelected(input).pipe(Effect.flip)).toMatchObject({
        cause: "bind failed",
      });
      expect((yield* service.state).sessions).toEqual([]);
      expect(f.held.size).toBe(0);
      fail = false;
      const opened = yield* service.openSelected(input);
      expect(opened.device.id).toBe(udid);
      expect(f.boundTargets.get(opened.agentDevice.session)).toEqual([]);
    }),
  ),
);

it.live.each(["folder reassignment", "host retry"])(
  "dispatches without a stock daemon and invalidates the simulator on %s",
  (reason) =>
    Effect.gen(function* () {
      const simulator = machine("x86sim:local", "ios");
      simulator.state.serial = udid;
      const f = fixture(simulator);
      Object.assign(simulator.host, {
        resetForRetry: Effect.sync(() => {
          simulator.state.generation.abort();
          expect(f.signals[0]?.aborted).toBe(true);
        }),
      });
      const stateDir = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectoryScoped({ prefix: "device-selection-" });
      }).pipe(Effect.provide(NodeServices.layer));
      const exec = NodeUtil.promisify(NodeChildProcess.execFile);
      yield* run(
        Effect.gen(function* () {
          const service = yield* makeWithHosts(
            f.hosts,
            undefined,
            () => Effect.die("Simulator must not use stock daemon credentials"),
            undefined,
            {
              bind: (input) => {
                if (input.backend) f.signals.push(input.backend.signal);
                return bindAgentDeviceLauncher({ ...input, stateDir, entryPath: undefined }).pipe(
                  Effect.provide(NodeServices.layer),
                  Effect.orDie,
                );
              },
              prune: (live) =>
                pruneAgentDeviceLaunchers({ stateDir, live }).pipe(
                  Effect.provide(NodeServices.layer),
                ),
            },
            { fragpipeBin: binary, start: f.start, runtimeBuild: "23A1", pollMs: 60_000 },
          );
          const hostId = simulator.host.id;
          const { agentDevice } = yield* service.openSelected(request(hostId));
          expect(agentDevice.targetArgs).toEqual([]);
          const cli = agentDevice.command;
          const status = ["mobile", "status", "--json"];
          yield* Effect.promise(async () => {
            expect(JSON.parse((await exec(cli, status)).stdout)).toEqual({
              schema: 1,
              appId: null,
              pid: null,
              launchId: null,
              running: false,
              foreground: false,
            });
            await expect(
              exec(cli, ["mobile", "logs", "--launch-id", "foreign"]),
            ).rejects.toMatchObject({
              stderr: expect.stringContaining("target_not_found"),
            });
            await expect(exec(cli, ["home", "--phone", "other"])).rejects.toMatchObject({
              stderr: expect.stringContaining("invalid_request"),
            });
          });
          expect(
            yield* service
              .agentLauncher({
                threadId: second,
                hostId,
                deviceId: udid,
                targetArgs: [],
              })
              .pipe(Effect.flip),
          ).toMatchObject({ cause: { mobile: { code: "device_busy" } } });
          if (reason === "host retry") {
            yield* service.retryHost(hostId);
          } else {
            simulator.state.folder = "device-a64-2";
            yield* Effect.promise(async () => {
              await expect(exec(cli, status)).rejects.toMatchObject({
                stderr: expect.stringContaining("device_disconnected"),
              });
            });
          }
          expect(f.signals[0]?.aborted).toBe(true);
          yield* f.released;
          expect((yield* service.state).sessions).toEqual([]);
          expect(yield* service.checkDisconnect(threadId).pipe(Effect.flip)).toMatchObject({
            mobile: disconnected,
          });
        }),
      );
    }),
);

it.live("arbitrates contenders, binds the booted serial, and holds the AVD through cleanup", () =>
  run(
    Effect.gen(function* () {
      const atlas = machine();
      const f = fixture(atlas);
      const service = yield* f.make();
      const results = yield* Effect.forEach(
        [threadId, second],
        (id) => service.openSelected({ ...request(), threadId: id }).pipe(Effect.result),
        { concurrency: 2 },
      );
      expect(results.find((r) => r._tag === "Failure")?.failure).toMatchObject({
        mobile: { code: "device_busy" },
      });
      const win = results.find((r) => r._tag === "Success")!.success;
      expect(win.agentDevice.targetArgs).toEqual([]);
      expect(f.boundTargets.get(win.agentDevice.session)).toContain("emulator-5562");
      expect(win.device.id).toBe("emulator-5562");
      const [session] = (yield* service.state).sessions;
      expect(session?.deviceId).toBe(win.device.id);
      expect(
        yield* service.agentLauncher({
          threadId: session!.threadId,
          hostId: "atlas",
          deviceId: win.device.id,
          targetArgs: ["--serial", "other"],
        }),
      ).toMatchObject({ _tag: "Some", value: win.agentDevice.command });
      expect(f.signals).toHaveLength(1);
      expect(isOpenResult({ ...win, quickStart: "bound" })).toBe(true);
      expect(f.calls.filter((args) => args[0] === "mobile-lease")).toHaveLength(2);
      expect(atlas.state.boots).toBe(1);
      expect(yield* service.releaseIdleClaim(session!, Effect.succeed(true))).toBe(false);
      const again = yield* service.openSelected(request()).pipe(Effect.flip);
      expect(again).toMatchObject({ mobile: { code: "device_busy" } });
      const competing = yield* service
        .open({
          hostId: "atlas",
          deviceId: win.device.id,
          platform: "android",
          threadId: second,
        })
        .pipe(Effect.flip);
      expect(competing).toMatchObject({ cause: { mobile: { code: "device_busy" } } });
      expect(f.held.has("avd:atlas:Pixel")).toBe(true);
      yield* service.close({ threadId: session!.threadId });
      expect(f.events.slice(-3)).toEqual(["close", "prune", "release:avd:atlas:Pixel"]);
      expect(f.held.size).toBe(0);
    }),
  ),
);

it.live.each(["explicit", "selected"])(
  "excludes aliases of the same host after a %s open",
  (first) =>
    run(
      Effect.gen(function* () {
        const atlas = machine();
        const alias = machine("studio");
        alias.state.owner = "atlas";
        atlas.state.serial = alias.state.serial = "emulator-5562";
        const f = fixture(atlas, alias);
        const service = yield* f.make();
        const explicit = service.open({
          threadId: second,
          hostId: "studio",
          deviceId: alias.state.serial,
          platform: "android",
        });
        if (first === "explicit") {
          yield* explicit;
          expect(yield* service.openSelected(request()).pipe(Effect.flip)).toMatchObject({
            mobile: { code: "device_busy" },
          });
        } else {
          yield* service.openSelected(request());
          expect(yield* explicit.pipe(Effect.flip)).toMatchObject({
            cause: { mobile: { code: "device_busy" } },
          });
        }
        expect((yield* service.state).sessions).toHaveLength(1);
      }),
    ),
);

it.live("keeps failed release evidence when a different host opens the same serial", () =>
  run(
    Effect.gen(function* () {
      const nomad = machine("nomad");
      nomad.state.serial = "emulator-5562";
      const f = fixture(machine(), nomad);
      const service = yield* makeWithHosts(
        f.hosts,
        undefined,
        () => Effect.succeed("/config"),
        undefined,
        { ...f.launchers, release: () => Effect.succeed(false) },
        { fragpipeBin: binary, start: f.start },
      );
      const first = yield* service.openSelected(request());
      const target = { threadId, hostId: "atlas", deviceId: first.device.id };
      expect(yield* service.close(target).pipe(Effect.flip)).toMatchObject({
        cause: { mobile: disconnected },
      });
      expect(f.held.size).toBe(0);
      const second = yield* service.openSelected(request("nomad"));
      expect(second.device.id).toBe(first.device.id);
      yield* service.checkDisconnect(threadId);
      expect(
        yield* service.checkDisconnect(threadId, target.hostId, target.deviceId).pipe(Effect.flip),
      ).toMatchObject({ mobile: disconnected });
    }),
  ),
);

it.live("keeps the active screenshot target when an older session disconnects", () =>
  run(
    Effect.gen(function* () {
      const nomad = machine("nomad");
      nomad.state.serial = "emulator-5562";
      const f = fixture(machine(), nomad);
      const service = yield* f.make();
      const old = yield* service.openSelected(request());
      yield* service.openSelected(request("nomad"));
      f.hosts.delete("atlas");
      yield* service.refreshHosts;
      yield* service.checkDisconnect(threadId);
      yield* service.checkDisconnect(threadId, "nomad");
      expect((yield* service.sessionsForThread(threadId)).at(-1)?.hostId).toBe("nomad");
      expect(
        yield* service.checkDisconnect(threadId, "atlas", old.device.id).pipe(Effect.flip),
      ).toMatchObject({ mobile: disconnected });
    }),
  ),
);

// The test clock stays frozen while both platforms ask for a decision.
it.effect("advances host revisions across interleaved Android and x86Sim opens in one ms", () =>
  run(
    Effect.gen(function* () {
      const simulator = machine("x86sim:local", "ios");
      simulator.state.serial = udid;
      const f = fixture(machine("local"), simulator);
      const paused = Promise.withResolvers<NodeStream.Readable>();
      const service = yield* makeWithHosts(
        f.hosts,
        undefined,
        () => Effect.succeed("/config"),
        undefined,
        f.launchers,
        {
          fragpipeBin: binary,
          runtimeBuild: "23A1",
          start: (...args) => {
            const child = f.start(...args);
            if (args[1][0] === "mobile-lease" && args[1][3]?.startsWith("avd:"))
              paused.resolve(child.stdout.pause());
            return child;
          },
        },
      );
      const [android, ios] = yield* Effect.all(
        [
          service.openSelected(request("local")),
          Effect.gen(function* () {
            const receipt = yield* Effect.promise(() => paused.promise);
            try {
              return yield* service.openSelected(request("x86sim:local"));
            } finally {
              receipt.resume();
            }
          }),
        ],
        { concurrency: 2 },
      );
      const [androidInventory, iosInventory] = f.inventories;
      expect(iosInventory!.hostId).toBe(androidInventory!.hostId);
      expect(iosInventory!.revision).toBeGreaterThan(androidInventory!.revision);
      expect(android.device.id).toBe("emulator-5562");
      expect(ios.device.id).toBe(udid);
      expect(f.held.size).toBe(2);
    }),
  ),
);

it.effect("never reuses a host revision across independent device services in one ms", () =>
  run(
    Effect.gen(function* () {
      const android = fixture(machine("local"));
      const simulator = machine("x86sim:local", "ios");
      simulator.state.serial = udid;
      const ios = fixture(simulator);
      const first = yield* android.make();
      const second = yield* ios.make();
      yield* first.openSelected(request("local"));
      yield* second.openSelected(request("x86sim:local"));
      expect(ios.inventories[0]!.hostId).toBe(android.inventories[0]!.hostId);
      expect(ios.inventories[0]!.revision).toBeGreaterThan(android.inventories[0]!.revision);
    }),
  ),
);

it.live("reports host removal instead of selecting the previous screenshot target", () =>
  run(
    Effect.gen(function* () {
      const nomad = machine("nomad");
      nomad.state.serial = "emulator-5562";
      const f = fixture(machine(), nomad);
      const service = yield* f.make();
      yield* service.openSelected(request());
      yield* service.openSelected(request("nomad"));
      f.hosts.delete("nomad");
      yield* service.refreshHosts;
      expect(yield* service.checkDisconnect(threadId).pipe(Effect.flip)).toMatchObject({
        mobile: disconnected,
      });
      expect([...f.held.keys()]).toEqual(["avd:atlas:Pixel"]);
      expect((yield* service.sessionsForThread(threadId)).map((s) => s.hostId)).toEqual(["atlas"]);
    }),
  ),
);

it.live("discards screenshot bytes when a serial changes hands during the request", () =>
  run(
    Effect.gen(function* () {
      const atlas = machine();
      const f = fixture(atlas);
      const service = yield* f.make();
      const { device } = yield* service.openSelected(request());
      atlas.state.shot = Effect.sync(() => {
        atlas.state.transport++;
        return new Uint8Array(
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
          ),
        );
      });
      const error = yield* service
        .screenshot({ hostId: "atlas", deviceId: device.id })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ cause: { mobile: disconnected } });
    }),
  ),
);

it.live.each([false, true])(
  "holds shutdown ownership through delayed success; second serial replaced: %s",
  (replace) =>
    run(
      Effect.gen(function* () {
        const atlas = machine();
        const nomad = machine("nomad");
        nomad.state.serial = "emulator-5562";
        const f = fixture(atlas, nomad);
        const service = yield* f.make();
        yield* service.openSelected(request());
        yield* service.openSelected(request("nomad"));
        atlas.state.shutdown = Effect.gen(function* () {
          if (replace) {
            nomad.state.transport++;
            expect(yield* f.released).toBe("avd:nomad:Pixel");
          } else {
            yield* Effect.yieldNow;
          }
          expect(f.held.has("avd:atlas:Pixel")).toBe(true);
        });
        const result = yield* service.close({ threadId, shutdown: true }).pipe(Effect.result);
        if (replace) {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { cause: { mobile: disconnected } },
          });
          expect(nomad.state.shutdowns).toBe(0);
        } else {
          expect(result._tag).toBe("Success");
          expect(nomad.state.shutdowns).toBe(1);
          yield* service.checkDisconnect(threadId);
        }
        expect(atlas.state.shutdowns).toBe(1);
        expect(f.held.size).toBe(0);
      }),
    ),
);

it.live("does not serialize unrelated hosts behind a boot or alias equally named AVDs", () =>
  run(
    Effect.gen(function* () {
      const atlas = machine();
      const nomad = machine("nomad");
      nomad.state.serial = "emulator-5562";
      const booting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      atlas.state.boot = Effect.promise(() => {
        booting.resolve();
        return resume.promise;
      });
      const f = fixture(atlas, nomad);
      const service = yield* f.make();
      yield* Effect.all(
        [
          service.openSelected(request()),
          Effect.gen(function* () {
            yield* Effect.promise(() => booting.promise);
            const win = yield* service.openSelected(request("nomad"));
            expect(win.selectionMeta?.resourceId).toBe("avd:nomad:Pixel");
            resume.resolve();
          }),
        ],
        { concurrency: 2 },
      );
      expect([...f.held.keys()]).toEqual(["avd:atlas:Pixel", "avd:nomad:Pixel"]);
      yield* service.close({ threadId, hostId: "atlas" });
      expect([...f.held.keys()]).toEqual(["avd:nomad:Pixel"]);
    }),
  ),
);

it.live.each([
  "PATH",
  "ANDROID_SDK_ROOT",
  "ANDROID_HOME",
  "legacy",
  "adb",
  "emulator",
  "missing",
  "failed",
])("resolves stopped profiles on the device host: %s", (source) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "avd-lookup-" });
    const sdk = `${cwd}/sdk with spaces`;
    const bin = `${cwd}/bin`;
    const env: NodeJS.ProcessEnv = { PATH: `.:${bin}`, HOME: cwd, USERPROFILE: cwd };
    const executable = Effect.fnUntraced(function* (dir: string, name: string, body: string) {
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(`${dir}/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    });
    const profile = `[ "$*" = "list avd" ] || exit 1
echo 'Name: ${managedAvd}
Device: pixel_7 (Google)
Based on: Android 15.0 Tag/ABI: default/x86_64'`;
    yield* executable(cwd, "avdmanager", profile);
    if (source === "adb" || source === "emulator") {
      const dir = `${sdk}/${source === "adb" ? "platform-tools" : "emulator"}`;
      yield* executable(dir, source, "exit 1");
      yield* fs.makeDirectory(bin);
      yield* fs.symlink(`${dir}/${source}`, `${bin}/${source}`);
    } else if (source === "ANDROID_HOME") {
      env.ANDROID_HOME = sdk;
      yield* executable(`${sdk}/cmdline-tools/.backup/bin`, "avdmanager", "exit 1");
    } else {
      env.ANDROID_SDK_ROOT = sdk;
    }
    if (source === "PATH" || source === "failed") {
      yield* executable(bin, "avdmanager", source === "PATH" ? profile : `${profile}\nexit 1`);
    }
    if (source !== "missing") {
      const tools =
        source === "legacy"
          ? "tools"
          : source === "ANDROID_HOME"
            ? "cmdline-tools/23.0"
            : "cmdline-tools/latest";
      yield* executable(
        `${sdk}/${tools}/bin`,
        "avdmanager",
        source === "PATH" ? "exit 1" : profile,
      );
    }
    const atlas = machine();
    atlas.state.avd = managedAvd;
    const original = atlas.ready.run;
    atlas.ready.run = (command, args) =>
      command !== atlas.ready.nodePath
        ? original(command, args)
        : Effect.sync(() => {
            const result = NodeChildProcess.spawnSync(process.execPath, args, {
              cwd,
              env,
              encoding: "utf8",
            });
            return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
          });
    const f = fixture(atlas);
    yield* run(
      Effect.gen(function* () {
        const service = yield* f.make();
        if (source === "missing" || source === "failed") {
          expect(yield* service.openSelected(request()).pipe(Effect.flip)).toMatchObject({
            mobile: { code: "inventory_incomplete" },
          });
          expect(f.inventories[0]).toMatchObject({ complete: false, devices: [] });
          expect(f.calls.some(([cmd]) => cmd === "mobile-lease")).toBe(false);
          expect(atlas.state.boots).toBe(0);
        } else {
          yield* service.openSelected(request());
          expect(f.inventories[0]).toMatchObject({
            complete: true,
            devices: [
              { state: "stopped", avd: managedAvd, model: "pixel_7 (Google)", abi: "x86_64" },
            ],
          });
          yield* service.close({ threadId });
        }
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  { port: 5560, workers: "distinct" },
  { port: 5554, workers: "distinct" },
  { port: 5558, workers: "distinct" },
  { port: 5560, workers: "unknown" },
  { port: 5560, workers: "late" },
  { port: 5560, workers: "occupied" },
  { port: 5560, workers: "absent" },
])("checks Nomad port $port with $workers workers", ({ port, workers }) =>
  run(
    Effect.gen(function* () {
      const nomad = machine("ssh-alias");
      const { state, ready } = nomad;
      state.owner = "nomad";
      state.avd = managedAvd;
      if (workers !== "absent")
        state.peer = "emulator-5554 device transport_id:8\nemulator-5558 device transport_id:9\n";
      const f = fixture(nomad);
      const original = ready.run;
      const key = `avd:nomad:${managedAvd}`;
      ready.run = (command, args) => {
        const ok = (stdout: string) => Effect.succeed({ code: 0, stdout, stderr: "" });
        if (command === "systemctl") {
          if (args[1] === "show") {
            const exe = "/nix/store/android-sdk/emulator/emulator";
            return ok(
              `{ path=${exe} ; argv[]=${exe} -avd ${managedAvd} -port ${port} -no-window -no-audio -no-boot-anim ; ignore_errors=no ; }\n`,
            );
          }
          expect(args).toEqual(["--user", "start", "mobile-emulator.service"]);
          expect(f.held.has(key)).toBe(true);
          state.boots++;
          state.serial = `emulator-${port}`;
          return ok("");
        }
        if (command === "emulator" && args[0] === "-list-avds") return ok(managedAvd);
        if (command === "adb" && args[0] === "-s") {
          expect(args[1]).toBe("emulator-5560");
          if (args[2] === "wait-for-device") return ok("");
          if (args.includes("sys.boot_completed")) return ok("1");
          if (args.includes("getprop")) return ok("[ro.kernel.qemu]: [1]");
        }
        return original(command, args);
      };
      const ops = makeDeviceHubOperations({
        hostId: nomad.host.id,
        origin: ready.hub.origin,
        platformAvailable: () => Effect.succeed(true),
        run: ready.run,
        http: HttpClient.make((req) => {
          if (req.url === `${ready.hub.origin}/api/devices`) {
            const fallback = workers === "unknown" || workers === "absent";
            const hideWorkers = fallback || workers === "late";
            const list = {
              simulators: [],
              emulators: hideWorkers
                ? []
                : [5554, 5558].map((slot) => ({
                    id: `emulator-${slot}`,
                    name: workers === "occupied" && slot === 5558 ? managedAvd : `worker-${slot}`,
                    version: "Android",
                    platform: "android",
                    booted: true,
                    physical: false,
                  })),
              errors: fallback
                ? [{ message: "[android-utils] Failed to run `avdmanager list avd`:" }]
                : [],
            };
            return Effect.succeed(HttpClientResponse.fromWeb(req, Response.json(list)));
          }
          expect(req.url).toBe(`${ready.hub.origin}/vendor/serve-emu/health?device=emulator-5560`);
          return Effect.succeed(HttpClientResponse.fromWeb(req, Response.json({ ok: true })));
        }),
      });
      Object.assign(ready.devices, { list: ops.list, boot: ops.boot });
      const service = yield* f.make();
      const open = service.openSelected(request(nomad.host.id));
      if (workers === "unknown" || workers === "occupied") {
        expect(yield* open.pipe(Effect.flip)).toMatchObject({
          mobile: { code: workers === "unknown" ? "inventory_incomplete" : "unavailable" },
        });
        expect(f.inventories[0]?.devices).toEqual([]);
        const explicit = yield* service
          .open({ threadId, hostId: nomad.host.id, platform: "android", deviceId: managedAvd })
          .pipe(Effect.result);
        expect(explicit._tag).toBe("Failure");
        expect(f.calls.some(([cmd]) => cmd === "mobile-lease")).toBe(false);
        expect(state.boots).toBe(0);
        return;
      }
      const admitted = port === 5560 && workers !== "late";
      if (admitted) {
        const result = yield* open;
        expect(result.device.id).toBe("emulator-5560");
        expect(f.boundTargets.get(result.agentDevice.session)).toContain("emulator-5560");
        expect(state.boots).toBe(1);
        yield* service.close({ threadId });
        expect(f.events.at(-1)).toBe(`release:${key}`);
      } else {
        expect(yield* open.pipe(Effect.flip)).toMatchObject({ mobile: { code: "unavailable" } });
        expect(f.calls.some(([cmd]) => cmd === "mobile-lease")).toBe(false);
        expect(state.boots).toBe(0);
      }
      expect(f.inventories[0]).toMatchObject({
        hostId: "nomad",
        complete: true,
        devices: [
          {
            avd: managedAvd,
            state: "stopped",
            blockers: admitted ? [] : ["worker_port_reserved"],
          },
        ],
      });
      expect(state.peerProbes).toBe(0);
    }),
  ),
);

it.live.each(["", "emulator-5554", "emulator-5558"])(
  "keeps Nomad worker ports out of both open paths: %s",
  (serial) =>
    run(
      Effect.gen(function* () {
        const nomad = machine("nomad");
        nomad.state.serial = serial;
        const f = fixture(nomad);
        const service = yield* f.make();
        expect(yield* service.openSelected(request("nomad")).pipe(Effect.flip)).toMatchObject({
          mobile: { code: "unavailable" },
        });
        expect(
          (yield* service
            .open({ threadId, hostId: "nomad", platform: "android", deviceId: serial || "Pixel" })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(nomad.state.boots).toBe(0);
        expect(f.held.size).toBe(0);
      }),
    ),
);

it.live.each([
  { event: "vanishes", changed: "" },
  { event: "goes offline", changed: "USB88 offline transport_id:8\n" },
  { event: "changes transport", changed: "USB88 device transport_id:9\n" },
])("probes only the selected phone until a reserved peer $event", ({ changed }) =>
  run(
    Effect.gen(function* () {
      const atlas = machine();
      atlas.state.serial = "USB42";
      atlas.state.peer = "USB88 device transport_id:8\n";
      const f = fixture(atlas);
      const policy = { enabled: true, peerId: "phone", phoneAddress: "10.0.0.8" };
      const owner = { deviceId: policy.peerId, threadId: "share", reservationId: "held" };
      const expiresAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
      const adbEndpoint = { host: "127.0.0.1", port: 12345, serial: "127.0.0.1:12345" };
      const active = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      f.shares.snapshot = () => [{ ...policy, reservationId: owner.reservationId }];
      const reservation = f.shares.registry.withReservation({
        policy: { ...policy, projectRoot: "/project", sessionDurationSeconds: 120 },
        session: {
          deviceId: owner.deviceId,
          peerIp: policy.phoneAddress,
          proofKeyThumbprint: "proof",
          expiresAt,
          adbEndpoint,
          readPhone: async () => ({
            transport: "wifi",
            serial: adbEndpoint.serial,
            transportId: 1,
            state: "device",
            model: "Pixel",
            properties: { transportId: 1, "ro.serialno": "USB88" },
          }),
        },
        offer: { ...owner, claimExpiresAt: expiresAt },
        target: { ...owner, projectRoot: "/project" },
        revoked: f.revoked.signal,
        claim: async () => ({ ...owner, expiresAt }),
        use: async () => {
          active.resolve();
          await done.promise;
        },
        cleanup: async () => {
          f.shares.snapshot = () => [];
        },
      });
      try {
        yield* Effect.promise(() => Promise.race([active.promise, reservation]));
        const service = yield* f.make();
        const opened = yield* service.openSelected(request());
        expect(opened.device.id).toBe("USB42");
        expect(f.held.size).toBe(2);
        expect(f.inventories[0]?.devices[1]).toMatchObject({
          busy: true,
          blockers: ["android_share_reserved"],
        });
        // Only the two complete inventories may issue getprop and dumpsys on USB88.
        expect(atlas.state.peerProbes).toBe(4);
        atlas.state.peer = changed;
        expect(yield* f.released).toBe(opened.selectionMeta!.resourceId);
        expect(f.held.size).toBe(1);
        expect(yield* service.checkDisconnect(threadId).pipe(Effect.flip)).toMatchObject({
          mobile: disconnected,
        });
      } finally {
        done.resolve();
        yield* Effect.promise(() => reservation);
      }
    }),
  ),
);

it.live(
  "probes physical identity and lock state and fails closed before queue reconciliation",
  () =>
    run(
      Effect.gen(function* () {
        const atlas = machine();
        atlas.state.serial = "USB42";
        atlas.state.locked = true;
        const f = fixture(atlas);
        const service = yield* f.make();
        expect(yield* service.openSelected(request()).pipe(Effect.flip)).toMatchObject({
          mobile: { code: "device_locked" },
        });
        expect(f.inventories[0]?.devices[0]).toMatchObject({
          kind: "physical",
          transport: "usb",
          locked: true,
        });
        atlas.state.locked = false;
        f.shares.snapshot = () => null;
        expect(yield* service.openSelected(request()).pipe(Effect.flip)).toMatchObject({
          mobile: { code: "device_busy" },
        });
        atlas.state.hardware = "different";
        expect(yield* service.openSelected(request()).pipe(Effect.flip)).toMatchObject({
          mobile: { code: "inventory_incomplete" },
        });
        expect(f.held.size).toBe(0);
      }),
    ),
);

it.live("interrupts launch and reaps the holder on serial reassignment", () =>
  run(
    Effect.gen(function* () {
      const atlas = machine();
      const f = fixture(atlas);
      const interrupted = Promise.withResolvers<void>();
      const service = yield* makeWithHosts(
        new Map([["atlas", atlas.host]]),
        undefined,
        () => Effect.succeed("/config"),
        undefined,
        {
          ...f.launchers,
          bind: () =>
            Effect.suspend(() => {
              atlas.state.avd = "Other";
              return Effect.never.pipe(Effect.ensuring(Effect.sync(interrupted.resolve)));
            }),
        },
        { fragpipeBin: binary, start: f.start, pollMs: 5 },
      );
      expect(yield* service.openSelected(request()).pipe(Effect.flip)).toMatchObject({
        mobile: disconnected,
      });
      yield* Effect.promise(() => interrupted.promise);
      expect((yield* service.state).sessions).toEqual([]);
      expect(f.held.size).toBe(0);
    }),
  ),
);

it.live.each([
  "removed",
  "offline",
  "identity",
  "revoked",
  "holder EOF",
  "extra receipt",
  "stale_service",
  "credentials_expired",
  "stopped",
])("ends the exact session and pending work on %s", (failure) =>
  run(
    Effect.gen(function* () {
      const ios = ["stale_service", "credentials_expired", "stopped"].includes(failure);
      const host = ios ? "local" : "atlas";
      const m = machine(host, ios ? "ios" : "android");
      m.state.serial = ios ? udid : "USB42";
      const f = fixture(m);
      const service = yield* f.make();
      const win = yield* service.openSelected(request(host));
      const holder = f.held.get(win.selectionMeta!.resourceId)!;
      m.state.shot = Effect.suspend(() => {
        switch (failure) {
          case "removed":
          case "stopped":
            m.state.serial = "";
            break;
          case "offline":
            m.state.status = "offline";
            break;
          case "identity":
            m.state.transport++;
            break;
          case "revoked":
            f.revoked.abort();
            break;
          case "holder EOF":
            holder.end();
            break;
          case "extra receipt":
            holder.write("{}\n");
            break;
          default:
            m.state.hub = failure;
        }
        return Effect.never;
      });
      const error = yield* service
        .screenshot({ hostId: host, deviceId: win.device.id })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ cause: { mobile: disconnected } });
      yield* f.released;
      expect(f.signals[0]?.aborted).toBe(true);
      expect((yield* service.state).sessions).toEqual([]);
      expect(yield* service.checkDisconnect(threadId).pipe(Effect.flip)).toMatchObject({
        mobile: disconnected,
      });
      expect(m.state.boots).toBe(0);
    }),
  ),
);

it.live("cancels a pending simulator boot when the hub generation expires", () =>
  run(
    Effect.gen(function* () {
      const simulator = machine("harbor", "ios");
      simulator.state.boot = Effect.suspend(() => {
        simulator.state.hub = "stale_service";
        return Effect.never;
      });
      const f = fixture(simulator);
      const service = yield* f.make();
      const error = yield* service.openSelected(request("harbor")).pipe(Effect.flip);
      expect(error).toMatchObject({ mobile: disconnected });
      expect(f.held.size).toBe(0);
      expect((yield* service.state).bootingDevices).toEqual([]);
    }),
  ),
);

it.live("detects an idle emulator exit and never reuses the expired launcher", () =>
  run(
    Effect.gen(function* () {
      const atlas = machine();
      const f = fixture(atlas);
      const service = yield* f.make();
      const original = yield* service.openSelected(request());
      atlas.state.serial = "";
      yield* f.released;
      expect(f.signals[0]?.reason).toEqual(disconnected);
      expect((yield* service.state).sessions).toEqual([]);
      expect(atlas.state.boots).toBe(1);
      const reopened = yield* service.openSelected(request());
      expect(reopened.agentDevice.command).not.toEqual(original.agentDevice.command);
      yield* service.close({ threadId, shutdown: true });
      expect(f.held.size).toBe(0);
    }),
  ),
);

it.live("revalidates identity under the holder before attaching", () =>
  run(
    Effect.gen(function* () {
      const atlas = machine();
      atlas.state.serial = "USB42";
      const f = fixture(atlas);
      const service = yield* makeWithHosts(
        new Map([["atlas", atlas.host]]),
        undefined,
        () => Effect.succeed("/config"),
        undefined,
        f.launchers,
        {
          fragpipeBin: binary,
          shares: f.shares,
          start: (path, args, options) => {
            if (args[0] === "mobile-lease") atlas.state.transport++;
            return f.start(path, args, options);
          },
        },
      );
      expect(yield* service.openSelected(request()).pipe(Effect.flip)).toMatchObject({
        mobile: disconnected,
      });
      expect(f.held.size).toBe(0);
      expect(f.signals).toEqual([]);
      expect((yield* service.state).sessions).toEqual([]);
    }),
  ),
);

it("reaps a lease that acknowledges a different holder PID", async () => {
  const f = cli();
  const fragpipe = makeFragpipe(binary, (...args) =>
    Object.assign(f.start(...args), { pid: 4321 }),
  );
  await expect(fragpipe.hold("avd:atlas:Pixel")).rejects.toMatchObject({
    mobile: { code: "unavailable" },
  });
  expect(f.held.size).toBe(0);
});

it.live("binds only the canonical executable selected by the Linux server package", () =>
  Effect.gen(function* () {
    const resolve = (
      path: string | undefined,
      platform: NodeJS.Platform = "linux",
      realPath = path,
      mode = 0o555,
    ) =>
      packagedFragpipe.pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, { CANICODE_FRAGPIPE_BIN: path }),
        Effect.provide(
          FileSystem.layerNoop({
            realPath: (candidate) => Effect.succeed(realPath ?? candidate),
            stat: () => Effect.succeed({ type: "File", mode } as FileSystem.File.Info),
          }),
        ),
      );
    const rebuilt = `/nix/store/${"z".repeat(32)}-fragpipe-0.1.0/bin/fragpipe`;
    expect(yield* resolve(binary)).toBe(binary);
    expect(yield* resolve(rebuilt)).toBe(rebuilt);
    expect(yield* resolve(binary, "darwin")).toBeUndefined();
    expect(yield* resolve(binary, "linux", "/project/fragpipe")).toBeUndefined();
    expect(yield* resolve(binary, "linux", binary, 0o444)).toBeUndefined();
    for (const path of [undefined, "fragpipe", "/project/fragpipe", binary.replace("-1", "fake")]) {
      expect(yield* resolve(path)).toBeUndefined();
    }
  }),
);

it("rejects mixed selectors and never executes a workspace binary", async () => {
  expect(isOpenInput({ ...request(), deviceId: "Pixel" })).toBe(false);
  const f = cli();
  await expect(
    makeFragpipe("/project/fragpipe", f.start).hold("avd:atlas:Pixel"),
  ).rejects.toMatchObject({ mobile: { code: "unavailable" } });
  expect(f.calls).toEqual([]);
});
