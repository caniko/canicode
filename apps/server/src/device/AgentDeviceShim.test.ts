// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs the generated shell launcher and observes its real exit and stderr.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The external CLI and its marker fixtures share real temporary files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the fixture paths passed to the external launcher.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  DeviceOperationError,
  type DeviceToolOpenResult,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { DeviceHost, DeviceHostAgentReady } from "./DeviceHost.ts";
import { DeviceService, makeFragpipe, makeWithHosts } from "./DeviceService.ts";
import { inventoryRevisionLayer } from "./InventoryRevision.testkit.ts";
import { AndroidDebugFileOp, type AndroidDebugMarker } from "./AndroidDebugFileOp.ts";
import { androidTransportGuard, transportPin } from "./AndroidTransportGuard.ts";
import {
  androidSessionBackend,
  bindAgentDeviceLauncher,
  pruneAgentDeviceLaunchers,
  type SessionCommandBackend,
} from "./AgentDeviceShim.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const appId = "com.veyr.pandaclimber.smoke";
const path = "files/smoke/renderer";
const value = "vulkan";
const create = ["create", "--package", appId, "--path", path, "--value", value];
const status = {
  schema: 1,
  appId,
  launchId: "launch-1",
  launchedAtMs: 1200,
  pid: 123,
  running: true,
  foreground: true,
  healthy: true,
  renderer: value,
  locked: false,
} as const;

let stateDir: string;
let backend: SessionCommandBackend;
let marker: AndroidDebugMarker;
let controller: AbortController;

beforeEach(async () => {
  stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "shim-test-"));
  await NodeFSP.mkdir(NodePath.join(stateDir, "files/smoke"), { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(stateDir, "cli.mjs"),
    `
    import { copyFileSync, writeFileSync } from "node:fs";
    const args = process.argv.slice(2);
    if (args[0] === "install") {
      writeFileSync(new URL("./install.json", import.meta.url), JSON.stringify(args));
      console.log(JSON.stringify({success:true, data:{platform:"android", appId:"${appId}"}}));
      process.exit(0);
    }
    if (args[0] === "open" && args[2] === "--relaunch") {
      writeFileSync(new URL("./open.json", import.meta.url), JSON.stringify(args), { flag: "wx" });
      console.log(JSON.stringify({success:true, data:{appId:args[1]}}));
      process.exit(0);
    }
    if (args[0] === "screenshot") {
      writeFileSync(new URL("./capture.json", import.meta.url), JSON.stringify(args.slice(2)));
      copyFileSync(new URL("./screen.png", import.meta.url), args[1]);
    }
    if (args[0] === "wait") writeFileSync(new URL("./waiting", import.meta.url), String(process.pid));
    console.log(JSON.stringify(args));
    if (args[0] === "wait") process.stdin.resume();
  `,
  );
  controller = new AbortController();
  const adbPath = NodePath.join(stateDir, "adb");
  await NodeFSP.writeFile(
    adbPath,
    `#!/bin/sh
set -eu
cd "$(dirname "$0")"
[ "$5" = run-as ] && [ "$6" = "${appId}" ] || exit 1
shift 6
exec sh -c "$*"`,
    { mode: 0o700 },
  );
  marker = {
    adbPath,
    sessionId: "shim-test",
    serial: "emulator-5554",
    signal: controller.signal,
    appId,
    debuggable: true,
    path,
    value,
  };
  backend = {
    platform: "android",
    signal: controller.signal,
    status: async () => status,
    debugMarker: marker,
  };
});

afterEach(async () => {
  controller.abort();
  await NodeFSP.rm(stateDir, { recursive: true, force: true });
});

function bind(session: string, commands?: SessionCommandBackend) {
  return Effect.acquireRelease(
    bindAgentDeviceLauncher({
      stateDir,
      session,
      entryPath: NodePath.join(stateDir, "cli.mjs"),
      targetArgs: [
        "--config",
        NodePath.join(stateDir, "config"),
        "--session",
        session,
        "--serial",
        session,
      ],
      ...(commands && { backend: commands }),
    }),
    () => pruneAgentDeviceLaunchers({ stateDir, live: new Set() }),
  ).pipe(Effect.provide(NodeServices.layer));
}

describe("bound launcher", () => {
  it.live("retains Expo launch hints without allowing a target override or unbound relaunch", () =>
    Effect.gen(function* () {
      const session = "expo";
      const cli = yield* bind(session, {
        platform: "android",
        signal: controller.signal,
        ...androidSessionBackend({
          sessionId: session,
          serial: session,
          hostId: "local",
          signal: controller.signal,
          leaseHeld: () => true,
          async runAdb(args) {
            switch (args.slice(2).join(" ")) {
              case `shell pidof ${appId}`:
                return {
                  stdout: (await NodeFSP.readdir(stateDir)).includes("open.json") ? "521" : "",
                  stderr: "",
                };
              case "shell date +%s.%N":
                return { stdout: "1798650100.123456789", stderr: "" };
              case "shell cat /proc/521/stat":
                return { stdout: `521 (main) S ${"0 ".repeat(18)}89342 42`, stderr: "" };
              default:
                throw new Error("Unexpected Android command");
            }
          },
        }),
      });
      yield* Effect.promise(async () => {
        const args = [
          "open",
          appId,
          "--relaunch",
          "--metro-port",
          "8082",
          "--metro-host=localhost",
        ];
        for (const suffix of [["--serial=other"], ["--"]]) {
          await expect(exec(cli, [...args, ...suffix])).rejects.toMatchObject({
            stderr: expect.stringContaining("invalid_request"),
          });
        }
        expect(JSON.parse((await exec(cli, args)).stdout)).toMatchObject({ appId, pid: 521 });
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(stateDir, "open.json"), "utf8")),
        ).toEqual([
          ...args,
          "--json",
          "--config",
          NodePath.join(stateDir, "config"),
          "--session",
          session,
          "--serial",
          session,
        ]);
      });
    }),
  );

  it.live("rejects session and transport overrides before stock, help or mobile dispatch", () =>
    Effect.gen(function* () {
      const cli = yield* bind("first", backend);
      const other = yield* bind("second");
      yield* Effect.promise(async () => {
        const { stdout } = await exec(other, [
          "snapshot",
          "--device-orientation",
          "landscape",
          "--",
          "literal",
        ]);
        expect(JSON.parse(stdout)).toEqual([
          "snapshot",
          "--device-orientation",
          "landscape",
          "--config",
          NodePath.join(stateDir, "config"),
          "--session",
          "second",
          "--serial",
          "second",
          "--",
          "literal",
        ]);
        await expect(exec(cli, ["snapshot", "-sprivate-value"])).rejects.toMatchObject({
          code: 1,
          stderr: expect.not.stringContaining("private-value"),
        });
        for (const argv of [
          ["--session", "second", "snapshot"],
          ["snapshot", "-ssecond"],
          ["snapshot", "-s", "second"],
          ["--json", "open", "a", "--host=second"],
          ["--device", "second", "snapshot"],
          ["help", "--udid=second"],
          ["--", "open", "--serial", "second"],
          ["screenshot", "--platform=ios"],
          ["snapshot", "--no-session-lock"],
          ["open", appId, "--android-serial=second"],
          ["snapshot", "-dsecond"],
          ["snapshot", "--daemon-base-url=http://example.invalid"],
          ["snapshot", "--config=second"],
          ["mobile", "status", "--json", "--phone", "second"],
          ["mobile", "logs", "--launch-id", "--session=second", "--json"],
          ["mobile", "debug-file", ...create, "--hostId=second"],
        ]) {
          await expect(exec(cli, argv)).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining("Cannot override"),
          });
        }
      });
    }),
  );

  it.live("fails closed after invalidation, including on malformed commands", () =>
    Effect.gen(function* () {
      const cli = yield* bind("live", backend);
      yield* Effect.promise(async () => {
        expect(JSON.parse((await exec(cli, ["mobile", "status", "--json"])).stdout)).toEqual(
          status,
        );
        controller.abort();
        for (const argv of [["open", appId], ["mobile", "status", "--json"], ["--serial=other"]]) {
          await expect(exec(cli, argv)).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining(
              '"code":"device_disconnected","retryable":true,"sessionEnded":true',
            ),
          });
        }
      });
    }),
  );

  it.live("does not start an adapter command if the lease ends during validation", () =>
    Effect.gen(function* () {
      let dispatched = false;
      const cli = yield* bind("racing", {
        ...backend,
        async validate() {
          controller.abort();
        },
        async execute() {
          dispatched = true;
          throw new Error("expired dispatch");
        },
      });
      yield* Effect.promise(async () => {
        await expect(exec(cli, ["home"])).rejects.toMatchObject({
          stderr: expect.stringContaining("device_disconnected"),
        });
        expect(dispatched).toBe(false);
      });
    }),
  );

  it.live("interrupts a running stock command when its session disconnects", () =>
    Effect.gen(function* () {
      const cli = yield* bind("pending", backend);
      yield* Effect.promise(async () => {
        const pending = exec(cli, ["wait"], { timeout: 3000 });
        const ended = expect(pending).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("device_disconnected"),
        });
        pending.child.stdout!.once("data", () => controller.abort());
        await ended;
      });
    }),
  );

  it.live.each(["connected", "gone"])("retires a closed adapter when the CLI is %s", (caller) =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();
      const retired = Promise.withResolvers<void>();
      const cli = yield* bind("closing", {
        ...backend,
        async execute() {
          started.resolve();
          await drained.promise;
          return { code: 0, stdout: "closed", stderr: "" };
        },
        invalidate() {
          controller.abort();
          retired.resolve();
        },
      });
      yield* Effect.promise(async () => {
        const closing = exec(cli, ["close"]);
        await started.promise;
        if (caller === "gone") {
          closing.child.kill("SIGKILL");
          await expect(closing).rejects.toMatchObject({ killed: true });
        }
        drained.resolve();
        if (caller === "connected") expect((await closing).stdout).toBe("closed");
        await retired.promise;
        await expect(exec(cli, ["home"])).rejects.toMatchObject({
          stderr: expect.stringContaining("device_disconnected"),
        });
      });
    }),
  );

  it.live("discards a stock capture if the serial changes before upload", () =>
    Effect.gen(function* () {
      const cli = yield* bind("capture", {
        ...backend,
        async validate() {
          if ((await NodeFSP.readdir(stateDir)).includes("capture.json")) controller.abort();
        },
      });
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(stateDir, "screen.png"), screenshotPng(2, 2));
        const out = NodePath.join(stateDir, "stale.png");
        await expect(exec(cli, ["screenshot", out])).rejects.toMatchObject({
          stderr: expect.stringContaining("device_disconnected"),
        });
        await expect(NodeFSP.stat(out)).rejects.toMatchObject({ code: "ENOENT" });
      });
    }),
  );

  it.live("retires the binding when a backend reports the session ended", () =>
    Effect.gen(function* () {
      const cli = yield* bind("ended", {
        ...backend,
        async status() {
          throw { code: "device_disconnected", retryable: true, sessionEnded: true };
        },
      });
      yield* Effect.promise(async () => {
        for (const argv of [["mobile", "status", "--json"], ["snapshot"]]) {
          await expect(exec(cli, argv)).rejects.toMatchObject({
            stderr: expect.stringContaining("device_disconnected"),
          });
        }
      });
    }),
  );

  it.live("keeps launch logs within the requested session, PID and time boundary", () =>
    Effect.gen(function* () {
      const cli = yield* bind("logs", {
        ...backend,
        logs: async ({ pid, launchedAtMs }) => ({
          complete: true,
          lines: [
            { pid, timestampMs: launchedAtMs - 1, text: "prior launch" },
            { pid: 999, timestampMs: launchedAtMs, text: "other app" },
            { pid, timestampMs: launchedAtMs, text: "started" },
            { pid, timestampMs: launchedAtMs + 1, text: "running" },
          ],
        }),
      });
      yield* Effect.promise(async () => {
        const logs = ["mobile", "logs", "--launch-id"];
        for (const suffix of [[], ["--json"]]) {
          const { stdout } = await exec(cli, [...logs, status.launchId, ...suffix]);
          expect(JSON.parse(stdout)).toEqual({
            schema: 1,
            launchId: status.launchId,
            complete: true,
            lines: ["started", "running"],
          });
        }
        await expect(exec(cli, [...logs, "foreign", "--json"])).rejects.toMatchObject({
          stderr: expect.stringContaining("Unknown launch"),
        });
        await expect(exec(cli, ["mobile", "status", "--json", "extra"])).rejects.toMatchObject({
          stderr: expect.stringContaining("invalid_request"),
        });
      });
    }),
  );

  it.live("dispatches stock commands to a session adapter without passing overrides", () =>
    Effect.gen(function* () {
      const cli = yield* bind("adapter", {
        ...backend,
        execute: async (argv) => ({ code: 0, stdout: `adapter: ${argv.join(" ")}`, stderr: "" }),
      });
      yield* Effect.promise(async () => {
        expect((await exec(cli, ["tap", "12", "34"])).stdout).toBe("adapter: tap 12 34");
        await expect(exec(cli, ["tap", "--serial=second"])).rejects.toMatchObject({
          stderr: expect.stringContaining("Cannot override"),
        });
      });
    }),
  );

  it.live(
    "normalizes high-DPI PNG output and metadata from both stock and adapter screenshots",
    () =>
      Effect.gen(function* () {
        const png = screenshotPng(1440, 3200);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(stateDir, "screen.png"), png));
        const stock = yield* bind("stock");
        const adapter = yield* bind("adapter", { ...backend, screenshot: async () => png });
        yield* Effect.promise(async () => {
          for (const cli of [stock, adapter]) {
            const file = cli === stock ? "screenshot" : "adapter.png";
            const out = NodePath.join(stateDir, file);
            const { stdout } = await exec(
              cli,
              [
                "screenshot",
                ...(cli === stock
                  ? [file, "--pixel-density", "3", "--overlay-refs"]
                  : ["--out", out]),
                "--json",
              ],
              { cwd: stateDir },
            );
            expect(JSON.parse(stdout)).toEqual({
              path: out,
              width: 720,
              height: 1600,
              originalWidth: 1440,
              originalHeight: 3200,
              scaled: true,
            });
            const saved = await NodeFSP.readFile(out);
            expect([saved.readUInt32BE(16), saved.readUInt32BE(20)]).toEqual([720, 1600]);
          }
          const capture = NodePath.join(stateDir, "capture.json");
          expect(JSON.parse(await NodeFSP.readFile(capture, "utf8"))).toEqual([
            "--pixel-density",
            "3",
            "--overlay-refs",
            "--config",
            NodePath.join(stateDir, "config"),
            "--session",
            "stock",
            "--serial",
            "stock",
          ]);
          await exec(stock, ["--pixel-density=2", "screenshot", "--out", "inline.png"], {
            cwd: stateDir,
          });
          expect(JSON.parse(await NodeFSP.readFile(capture, "utf8")).slice(0, 2)).toEqual([
            "--pixel-density",
            "2",
          ]);
          for (const suffix of [[], ["--overlay-refs"], ["--session", "other"]]) {
            await expect(
              exec(stock, ["screenshot", "--pixel-density", ...suffix], { cwd: stateDir }),
            ).rejects.toMatchObject({ code: 1 });
          }
        });
      }),
  );
});

const binary = `/nix/store/${"a".repeat(32)}-fragpipe-1/bin/fragpipe`;
const serial = "emulator-5554";
const owner = NodeOS.hostname().split(".")[0]!;
const resourceId = `avd:${owner}:Pixel`;

// Model the Fragpipe protocol with a real holder process: the exclusive file
// remains locked until stdin EOF and a second hold must acquire the same key.
type HolderExit = number | "timeout";
function fragpipe(exitCode: HolderExit): NonNullable<Parameters<typeof makeFragpipe>[1]> {
  return (_, args) =>
    NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `
        const fs = require("node:fs");
        const send = data => console.log(JSON.stringify({ schema: 1, ...data }));
        const [command, ...args] = process.argv.slice(1);
        if (command === "mobile-target") {
          const { hostId, revision, devices: [device] } = JSON.parse(fs.readFileSync(0, "utf8"));
          send({ hostId, revision, deviceId: device.id, resourceId: device.resourceId,
            action: "use", bootTimeoutSeconds: 30 });
        } else {
          const key = args[2];
          if (command !== "mobile-lease" || args.join(" ") !== "hold --resource-id ${resourceId} --json")
            process.exit(2);
          fs.writeFileSync("held", key, { flag: "wx" });
          send({ status: "acquired", resourceId: key, pid: process.pid });
          process.stdin.resume().on("end", () => {
            const exit = ${JSON.stringify(exitCode)};
            // A child stuck after EOF must hit the real holder watchdog.
            if (exit === "timeout") return fs.watch("held");
            fs.unlinkSync("held");
            process.exitCode = exit;
          });
        }`,
        ...args,
      ],
      { cwd: stateDir },
    );
}

it("pins daemon install and launch to the original transport even after serial reuse", async () => {
  const dir = NodePath.join(stateDir, "guard");
  await NodeFSP.mkdir(dir);
  const adb = NodePath.join(dir, "adb");
  await NodeFSP.writeFile(adb, androidTransportGuard, { mode: 0o700 });
  const bin = NodePath.join(stateDir, "bin");
  await NodeFSP.mkdir(bin);
  await NodeFSP.writeFile(
    NodePath.join(bin, "adb"),
    `#!/bin/sh
echo "$@"
if [ "$1" = -P ]; then shift 2; fi
if [ "$1" = -t ] && [ "$2" != "$CURRENT_TRANSPORT" ]; then exit 1; fi
`,
    { mode: 0o700 },
  );
  const pin = (operation: string, session: string) =>
    exec("sh", ["-c", transportPin, "pin", dir, serial, "7", session, operation]);
  const run = (current: number, ...args: string[]) =>
    exec(adb, args, { env: { CANICODE_ADB_PATH: bin, CURRENT_TRANSPORT: String(current) } });
  await pin("bind", "first");
  expect((await run(7, "-s", serial, "install", "my app.apk")).stdout).toBe(
    "-t 7 install my app.apk\n",
  );
  await expect(pin("release", "stale")).rejects.toMatchObject({ code: 1 });
  for (const command of [
    ["install", "app.apk"],
    ["shell", "am", "start"],
  ]) {
    await expect(run(8, "-P", "5037", "-s", serial, ...command)).rejects.toMatchObject({
      code: 1,
      stdout: `-P 5037 -t 7 ${command.join(" ")}\n`,
    });
  }
  expect((await run(8, "-s", "other", "shell", "id")).stdout).toBe("-s other shell id\n");
  await pin("release", "first");
  expect((await run(8, "-s", serial, "shell", "id")).stdout).toBe(`-s ${serial} shell id\n`);
});

type SmokeExit = HolderExit | "daemon-error" | "fallback" | "stock";
function androidHost(exit: SmokeExit) {
  const device = {
    id: serial,
    platform: "android" as const,
    name: "Pixel",
    version: "15",
    physical: false,
    booted: true,
  };
  const ready: DeviceHostAgentReady = {
    nodePath: process.execPath,
    hub: { origin: "http://localhost" },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    upstream: () => Effect.succeed(null),
    agentDevice: {
      entryPath: "test",
      baseUrl: "http://localhost",
      token: "test",
      adbGuardDir: stateDir,
    },
    releaseAgentSession: () => {
      if (exit === "daemon-error" || exit === "fallback")
        return Effect.fail(
          new DeviceOperationError({
            operation: "close",
            reason: "request_failed",
            cause: new Error("daemon unreachable"),
          }),
        );
      if (exit === "stock")
        return Effect.promise(async () => {
          const pid = Number(await NodeFSP.readFile(NodePath.join(stateDir, "waiting"), "utf8"));
          expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
          expect(await NodeFSP.readFile(NodePath.join(stateDir, "held"), "utf8")).toBe(resourceId);
        });
      return Effect.void;
    },
    devices: {
      list: Effect.succeed({ devices: [device], detail: undefined }),
      boot: () => Effect.die("Already booted"),
      attach: () => Effect.void,
      shutdown: () => Effect.die("Unexpected shutdown"),
      screenshot: () => Effect.die("Expected the bound automation session to capture"),
    },
    run: (command, args, options) =>
      Effect.promise(async () => {
        if (command === "sh") {
          const { stdout, stderr } = await exec(command, args);
          return { code: 0, stdout, stderr };
        }
        expect(command).toBe("adb");
        const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
        if (args[0] === "devices")
          return ok(`List of devices attached\n${serial} device transport_id:7\n`);
        if (args.join(" ") === `-s ${serial} emu avd name`) return ok("Pixel\nOK\n");
        expect(args.slice(0, 2)).toEqual(["-t", "7"]);
        const action = args.slice(2).join(" ");
        switch (action) {
          case "shell getprop":
            return ok(
              "[ro.kernel.qemu]: [1]\n[ro.product.model]: [Pixel]\n[ro.product.cpu.abi]: [x86_64]",
            );
          case "shell dumpsys activity activities":
            return ok(`topResumedActivity=ActivityRecord{abcd u0 ${appId}/.MainActivity}`);
          case "shell dumpsys window":
            return ok(`isKeyguardShowing=false\nmCurrentFocus=Window{u0 ${appId}/.MainActivity}`);
          case `shell pidof ${appId}`:
            return (await NodeFSP.readdir(stateDir)).includes("open.json")
              ? ok("521")
              : { code: 1, stdout: "", stderr: "SSH command failed for test (exit 1)." };
          case "shell date +%s.%N":
            return ok("1798650100.123456789");
          case "shell cat /proc/521/stat":
            return ok(`521 (main) S ${"0 ".repeat(18)}89342 42`);
          case "logcat -d -T 1798650100.123456789 --pid=521 -v threadtime,epoch,usec":
            return ok(
              "1798650100.123455 521 521 I app: previous launch\n" +
                "1798650100.123458 999 999 I app: another app\n" +
                "1798650100.123459 521 521 I app: VEYR_READY ms=95 profile=auto\n" +
                "1798650100.123460 521 521 I app: renderer=Vulkan",
            );
          default: {
            expect(args.slice(2, 6)).toEqual(["shell", "-T", "run-as", appId]);
            const child = exec("sh", ["-c", args.slice(6).join(" ")], { cwd: stateDir });
            child.child.stdin!.end(options?.stdin);
            return ok((await child).stdout);
          }
        }
      }),
  };
  const host: DeviceHost["Service"] = {
    id: "local",
    label: "This machine",
    summary: Effect.succeed({
      id: "local",
      kind: "local",
      label: "This machine",
      platforms: [{ platform: "android", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    }),
    current: Effect.sync(() => ({ ...ready, devices: { ...ready.devices } })),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => Effect.succeed(ready),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    stop: Effect.void,
    stopAgent: Effect.void,
  };
  return host;
}

function smokeLayer(exitCode: SmokeExit) {
  const service = makeWithHosts(
    new Map([["local", androidHost(exitCode)]]),
    undefined,
    () => Effect.succeed(NodePath.join(stateDir, "config")),
    undefined,
    {
      bind: (input) =>
        bindAgentDeviceLauncher({
          ...input,
          stateDir,
          entryPath: NodePath.join(stateDir, "cli.mjs"),
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      release: () => Effect.succeed(exitCode === "fallback"),
      prune: (live) =>
        pruneAgentDeviceLaunchers({ stateDir, live }).pipe(Effect.provide(NodeServices.layer)),
    },
    {
      fragpipeBin: binary,
      runLocalNode: (args) =>
        Effect.promise(async () => {
          const { stdout } = await exec(process.execPath, args, {
            env: { HOME: stateDir, USERPROFILE: stateDir },
          });
          return { code: 0, stdout };
        }),
      start: fragpipe(typeof exitCode === "number" || exitCode === "timeout" ? exitCode : 0),
      pollMs: 60_000,
    },
  );
  return McpHttpServer.layerDeviceToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(liveThreadsLayer),
    Layer.provide(Layer.effect(DeviceService, service).pipe(Layer.provide(inventoryRevisionLayer))),
    Layer.provide(
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          enableDeviceSupport: true,
          enableAgentDeviceAccess: true,
        }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectService)({ getById: () => Effect.succeedNone })),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "mobile-smoke-" })),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(NodeServices.layer),
  );
}

const holderExits: SmokeExit[] = [0, 4, "timeout", "daemon-error", "fallback", "stock"];
it.live.each(holderExits)("Android smoke through device_close, teardown %s", (exitCode) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext, {
          environmentId: EnvironmentId.make("smoke"),
          requestNamespace: "smoke",
          thread: {
            threadId: ThreadId.make("thread-smoke"),
            providerSessionId: "smoke",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["device"] as const),
          issuedAt: 1,
        }),
        Effect.provideService(McpSchema.McpServerClient, {
          clientId: 1,
          clientCapabilities: {},
          clientInfo: { name: "smoke", version: "1" },
          protocolVersion: "2025-06-18",
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "smoke", version: "1" },
          },
          getClient: Effect.die("unused"),
        }),
      );
    const opened = yield* call("device_open", {
      platform: "android",
      selection: { policy: "fragpipe" },
    });
    expect(opened.isError, JSON.stringify(opened.content)).toBe(false);
    const { device, agentDevice, selectionMeta, capabilities } =
      opened.structuredContent as DeviceToolOpenResult;
    expect(selectionMeta).toMatchObject({ resourceId, hostId: device.hostId, deviceId: device.id });
    expect(capabilities).toEqual(["mobile.status", "mobile.logs", "mobile.debug-file"]);
    expect(agentDevice.targetArgs).toEqual([]);
    const target = { hostId: device.hostId, deviceId: device.id };
    const cli = agentDevice.command;
    if (exitCode === 0) {
      yield* Effect.promise(async () => {
        const run = async (...argv: string[]) => JSON.parse((await exec(cli, argv)).stdout);
        const sample = ["mobile", "status", "--json"];
        const debug = ["mobile", "debug-file"];
        const apk = NodePath.join(stateDir, "smoke.apk");
        expect(await run(...sample)).toMatchObject({
          locked: false,
          sessionId: agentDevice.session,
        });
        expect(await run("install", apk, "--json")).toMatchObject({ appId, installed: true });
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(stateDir, "install.json"), "utf8")),
        ).toEqual([
          "install",
          apk,
          "--json",
          "--platform",
          "android",
          "--serial",
          serial,
          "--config",
          NodePath.join(stateDir, "config"),
          "--session",
          agentDevice.session,
        ]);
        expect(await run(...debug, "create", "--app-id", appId)).toMatchObject({
          appId,
          present: true,
        });
        const file = NodePath.join(stateDir, "files/veyr-spatial-diagnostics");
        expect(await NodeFSP.readFile(file, "utf8")).toBe("auto");
        expect(await run(...sample)).toMatchObject({ appId, running: false });
        for (const argv of [
          ["open", appId, "--relaunch", "--serial=other"],
          [...debug, "remove", "--app-id", appId, "--session=other"],
        ]) {
          await expect(exec(cli, argv)).rejects.toMatchObject({
            stderr: expect.stringContaining("invalid_request"),
          });
        }
        const launch = await run("open", appId, "--relaunch", "--json");
        expect(launch).toMatchObject({ appId, launchId: expect.any(String), pid: 521 });
        const openArgs = JSON.parse(
          await NodeFSP.readFile(NodePath.join(stateDir, "open.json"), "utf8"),
        );
        expect(openArgs).toEqual([
          "open",
          appId,
          "--relaunch",
          "--json",
          "--platform",
          "android",
          "--serial",
          serial,
          "--config",
          NodePath.join(stateDir, "config"),
          "--session",
          agentDevice.session,
        ]);
        expect(await run("snapshot", "-i")).toEqual(["snapshot", "-i", ...openArgs.slice(4)]);
        const live = {
          appId,
          launchId: launch.launchId,
          pid: 521,
          running: true,
          foreground: true,
        };
        expect(await run(...sample)).toMatchObject(live);
        const logs = ["mobile", "logs", "--launch-id", launch.launchId, "--json"];
        const lines = {
          schema: 1,
          launchId: launch.launchId,
          complete: true,
          lines: ["VEYR_READY ms=95 profile=auto", "renderer=Vulkan"],
        };
        expect(await run(...logs)).toEqual(lines);
        for (let i = 0; i < 3; i++) expect(await run(...sample)).toMatchObject(live);
        const out = NodePath.join(stateDir, "shot.png");
        await NodeFSP.writeFile(NodePath.join(stateDir, "screen.png"), screenshotPng(900, 1800));
        expect(await run("screenshot", "--out", out, "--json")).toEqual({
          path: out,
          width: 800,
          height: 1600,
          originalWidth: 900,
          originalHeight: 1800,
          scaled: true,
        });
        expect((await NodeFSP.readFile(out)).readUInt32BE(20)).toBe(1600);
        expect(await run("screenshot", "--overlay-refs", out)).toMatchObject({
          path: out,
          scaled: true,
        });
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(stateDir, "capture.json"), "utf8")),
        ).toEqual(["--overlay-refs", ...openArgs.slice(4)]);
        expect(await run(...sample)).toMatchObject(live);
        expect(await run(...logs)).toEqual(lines);
        expect(await run(...debug, "remove", "--app-id", appId)).toEqual({
          schema: 1,
          appId,
          present: false,
        });
        await expect(NodeFSP.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await NodeFSP.readFile(NodePath.join(stateDir, "held"), "utf8")).toBe(resourceId);
      });
    }
    const waiting = exitCode === "stock" ? exec(cli, ["wait"], { timeout: 5000 }) : undefined;
    const stopped =
      waiting &&
      expect(waiting).rejects.toMatchObject({
        stderr: expect.stringContaining("device_disconnected"),
      });
    if (waiting) {
      const started = Promise.withResolvers<void>();
      waiting.child.stdout!.once("data", () => started.resolve());
      yield* Effect.promise(() => started.promise);
    }
    const closed = yield* call("device_close", target);
    if (stopped) yield* Effect.promise(() => stopped);
    if (exitCode === 4 || exitCode === "timeout" || exitCode === "daemon-error") {
      expect(closed.isError).toBe(true);
      expect((yield* call("device_close", target)).isError).toBe(true);
      return;
    }
    expect(closed.isError, JSON.stringify(closed.content)).toBe(false);
    expect(closed.structuredContent).toEqual({});
    const listed = yield* call("device_list", { hostId: device.hostId });
    expect(listed.structuredContent).toMatchObject({
      hostStatuses: { [owner]: { status: "ready" } },
      open: [],
    });
    yield* Effect.promise(async () => {
      const probe = await makeFragpipe(binary, fragpipe(0)).hold(resourceId);
      expect(probe?.resourceId).toBe(resourceId);
      await probe!.release();
    });
  }).pipe(Effect.provide(smokeLayer(exitCode))),
);

describe("AndroidDebugFileOp", () => {
  it("only lets the fixed-marker creator remove by app id", async () => {
    const owner = new AndroidDebugFileOp(marker);
    const other = new AndroidDebugFileOp(marker);
    const remove = ["remove", "--app-id", appId];
    await owner.execute(appId, ["create", "--app-id", appId]);
    await expect(other.execute(appId, remove)).rejects.toThrow(/ownership/);
    expect(await NodeFSP.readFile(NodePath.join(stateDir, path), "utf8")).toBe(value);
    await owner.execute(appId, remove);
    expect(await NodeFSP.readdir(NodePath.join(stateDir, "files/smoke"))).toEqual([]);
  });

  it.live("publishes exclusively and only removes this session's owned marker once", () =>
    Effect.gen(function* () {
      const cli = yield* bind("owner", backend);
      const other = yield* bind("other", backend);
      yield* Effect.promise(async () => {
        const debug = ["mobile", "debug-file"];
        const { ownership } = JSON.parse((await exec(cli, [...debug, ...create])).stdout);
        expect(await NodeFSP.readFile(NodePath.join(stateDir, path), "utf8")).toBe(value);
        const remove = [...debug, "remove", "--ownership", ownership];
        await expect(exec(other, [...debug, ...create])).rejects.toMatchObject({ code: 1 });
        await expect(exec(other, remove)).rejects.toMatchObject({ code: 1 });
        await expect(
          exec(cli, [...debug, "remove", "--ownership", "forged"]),
        ).rejects.toMatchObject({
          code: 1,
        });
        await expect(exec(cli, [...debug, "remove", "--app-id", appId])).rejects.toMatchObject({
          code: 1,
        });
        expect(await NodeFSP.readFile(NodePath.join(stateDir, path), "utf8")).toBe(value);
        expect(JSON.parse((await exec(cli, remove)).stdout)).toEqual({
          schema: 1,
          appId,
          present: false,
        });
        expect(await NodeFSP.readdir(NodePath.join(stateDir, "files/smoke"))).toEqual([]);
        await expect(exec(cli, remove)).rejects.toMatchObject({ code: 1 });
      });
    }),
  );

  it("rejects pre-existing files, symlinks, and replacements even with a valid token", async () => {
    const op = new AndroidDebugFileOp(marker);
    const file = NodePath.join(stateDir, path);
    await NodeFSP.writeFile(file, "original");
    await expect(op.execute(appId, create)).rejects.toThrow();
    expect(await NodeFSP.readFile(file, "utf8")).toBe("original");
    await NodeFSP.rm(file);
    await NodeFSP.symlink("missing", file);
    await expect(op.execute(appId, create)).rejects.toThrow();
    await NodeFSP.rm(file);
    const { ownership } = await op.execute(appId, create);
    await NodeFSP.rm(file);
    await NodeFSP.writeFile(file, "replacement");
    await expect(op.execute(appId, ["remove", "--ownership", ownership!])).rejects.toThrow();
    expect(await NodeFSP.readFile(file, "utf8")).toBe("replacement");
    await NodeFSP.symlink(stateDir, NodePath.join(stateDir, "files/redirect"));
    const linked = new AndroidDebugFileOp({ ...marker, path: "files/redirect/out" });
    await expect(linked.execute(appId, ["create", "--app-id", appId])).rejects.toThrow();
    await expect(NodeFSP.readFile(NodePath.join(stateDir, "out"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.live("rejects traversal, shell syntax, unapproved and non-debuggable packages", () =>
    Effect.gen(function* () {
      for (const bad of [
        "/files/x",
        "cache/x",
        "files/../x",
        "files//x",
        "files/$HOME",
        "files/a;id",
        "files/`id`",
        "files/a\nb",
      ]) {
        expect(() => new AndroidDebugFileOp({ ...marker, path: bad })).toThrow(/relative/);
      }
      expect(() => new AndroidDebugFileOp({ ...marker, value: "'$(id)" })).toThrow(/value/);
      expect(() => new AndroidDebugFileOp({ ...marker, appId: "x.y;id" })).toThrow(/package/);
      yield* Effect.promise(async () => {
        const op = new AndroidDebugFileOp(marker);
        for (const args of [
          ["create", "--app-id", "another.app"],
          [...create.slice(0, -1), "$(id)"],
          ["create", "--package", appId, "--path", "files/other", "--value", value],
        ])
          await expect(op.execute(appId, args)).rejects.toThrow(/Invalid/);
        await expect(op.execute("another.app", create)).rejects.toThrow(/active/);
        const release = new AndroidDebugFileOp({ ...marker, debuggable: false });
        await expect(release.execute(appId, create)).rejects.toThrow(/debuggable/);
      });
      const cli = yield* bind("ios", { ...backend, platform: "ios" });
      yield* Effect.promise(async () => {
        await expect(exec(cli, ["mobile", "debug-file", ...create])).rejects.toMatchObject({
          stderr: expect.stringContaining("unsupported_capability"),
        });
        expect(await NodeFSP.readdir(NodePath.join(stateDir, "files/smoke"))).toEqual([]);
      });
    }),
  );
});

function screenshotPng(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(NodeZlib.crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(Buffer.alloc((width + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
