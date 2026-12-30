// @effect-diagnostics-next-line nodeBuiltinImport:off - Types the intercepted Harbor process while preserving the real plist reader.
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Installer fixtures exercise executable permissions and symlink rejection on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Builds native bundle paths for the external plist reader.
import * as NodePath from "node:path";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The detached console has independent stdout and stderr pipes.
import * as NodeStream from "node:stream";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import {
  DeviceMobileLogs,
  DeviceMobileStatus,
  DeviceOperationError,
  type DeviceSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { X86SimAgentAdapter } from "./X86SimAgentAdapter.ts";
import type { X86SimDeviceHost } from "./X86SimDeviceHost.ts";

const harbor = vi.hoisted(() => ({ exec: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", async (load) => {
  const original = await load<typeof NodeChildProcess>();
  const exec = NodeUtil.promisify(original.execFile);
  return {
    ...original,
    spawn: harbor.spawn,
    execFile: Object.assign(vi.fn(), {
      [NodeUtil.promisify.custom]: (
        file: string,
        args: string[],
        options: NodeChildProcess.ExecFileOptions,
      ) => (file === "python3" ? exec(file, args, options) : harbor.exec(file, args, options)),
    }),
  };
});

const device: DeviceSummary = {
  id: "f12801d9-364c-4c0a-a7c2-2ac74193d22e",
  hostId: "x86sim:local",
  name: "Simulator",
  platform: "ios",
  version: "18",
  physical: false,
  booted: true,
};
const folder = "device-a64-1";
const prefix = ["exec", "--", "x86sim", "--phone", folder];
const appId = "com.example.Veyr";
const hostPid = 97001;
const guestPid = 304;
const status = ["mobile", "status", "--json"];
const decodeStatus = Schema.decodeUnknownSync(DeviceMobileStatus);
const decodeLogs = Schema.decodeUnknownSync(DeviceMobileLogs);
const logs = (id: string) => ["mobile", "logs", "--launch-id", id, "--json"];
const host = { screenshot: vi.fn<X86SimDeviceHost["screenshot"]>() };
const unsupported = { code: "unsupported_capability", reason: "unsupported_capability" };

class Launcher extends NodeEvents.EventEmitter {
  readonly stdout = new NodeStream.PassThrough();
  readonly stderr = new NodeStream.PassThrough();
  exited = false;
  readonly pid: number;
  constructor(pid: number) {
    super();
    this.pid = pid;
  }
  exit(code: number | null = null) {
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit("close", code));
  }
}

function state(pid = guestPid, foreground = true) {
  return { stdout: JSON.stringify({ bundleId: appId, pid, running: true, foreground }) };
}

let adapter: X86SimAgentAdapter;
let child: Launcher;
beforeEach(() => {
  adapter = new X86SimAgentAdapter({ host, device, folder });
  child = new Launcher(hostPid);
  harbor.exec.mockResolvedValue(state());
  harbor.spawn.mockImplementation(() => {
    queueMicrotask(() => child.stdout.write(`${appId}: ${guestPid}\n`));
    return child;
  });
  vi.spyOn(process, "kill").mockImplementation((pid) => {
    if (pid === -child.pid && !child.exited) child.exit();
    return true;
  });
});

afterEach(async () => {
  await adapter.disconnect();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("restricted session", () => {
  it("advertises only the iOS mobile extensions and reports no guest before open", async () => {
    const help = await adapter.run(["help"]);
    expect(help).toMatchObject({
      capabilities: ["mobile.status", "mobile.logs"],
      commands: expect.arrayContaining(["apps", "screenshot", "mobile status --json", "close"]),
    });
    expect(await adapter.run(["capabilities"])).toEqual(help);
    expect(await adapter.run(["help", "open"])).toMatchObject({
      diagnostics: ["VEYR_PRESENTATION_DIAGNOSTICS=1", "VEYR_SPATIAL_DIAGNOSTICS=1"],
    });
    expect(await adapter.run(status)).toEqual({
      schema: 1,
      appId: null,
      pid: null,
      launchId: null,
      running: false,
      foreground: false,
    });
    expect(harbor.exec).not.toHaveBeenCalled();
  });

  it.each([
    "help snapshot",
    "snapshot",
    "accessibility snapshot",
    "record start",
    "recording stop",
    "camera",
    "network inspect",
    "shell ls",
    "exec id",
    "debug",
    "mobile debug-file create --app-id com.example.Veyr",
    "mobile debug-file remove --app-id com.example.Veyr",
    "mobile debug-file anything",
    "mobile shell",
    "--phone device-a64-2 apps",
    "apps --udid other",
    "open --device other com.example.Veyr",
    "install app.ipa",
    "install Demo.app --sign",
    "sign Demo.app",
    "install --physical Demo.app",
    "install --target=physical",
    "open --phone device-a64-2",
    "open --platform android",
    "open --relaunch --relaunch com.example.Veyr",
    "open com.example.Veyr;id",
    "open com.example.Veyr -- --shell",
    "mobile logs --launch-id --phone",
    "mobile status --json --host remote",
    "mobile status",
    "screenshot /tmp/image.png",
    "close --all",
    "home --session remote",
    "tap 1 -2",
    "tap 1 2 --phone other",
    "swipe 1 2 3",
    "swipe 1 2 3 4 --help",
    "keyboard --phone=other",
    "keyboard text --udid other",
  ])("rejects %s without touching the host", async (line) => {
    await expect(adapter.run(line.split(" "))).rejects.toMatchObject({
      ...unsupported,
      ...(line.startsWith("mobile debug-file")
        ? {
            mobile: {
              code: unsupported.code,
              capability: "mobile.debug-file",
              sessionEnded: false,
              retryable: false,
            },
          }
        : {}),
    });
    expect(harbor.exec).not.toHaveBeenCalled();
    expect(harbor.spawn).not.toHaveBeenCalled();
    expect(host.screenshot).not.toHaveBeenCalled();
  });

  it.each([
    "PATH=/tmp",
    "DYLD_INSERT_LIBRARIES=1",
    "VEYR_SPATIAL_DIAGNOSTICS=0",
    "VEYR_PRESENTATION_DIAGNOSTICS=true",
    "VEYR_SPATIAL_DIAGNOSTICS=1\n--phone other",
    "VEYR_SPATIAL_DIAGNOSTICS=1\0",
    "--phone",
    "",
  ])('rejects env "%s"', async (value) => {
    await expect(adapter.run(["open", appId, "--env", value])).rejects.toMatchObject(unsupported);
    expect(harbor.spawn).not.toHaveBeenCalled();
  });

  it("rejects physical, Android and malformed bindings", () => {
    for (const override of [
      { physical: true },
      { platform: "android" as const },
      { id: "--udid" },
    ]) {
      expect(
        () => new X86SimAgentAdapter({ host, folder, device: { ...device, ...override } }),
      ).toThrow("unsupported_capability");
    }
    expect(() => new X86SimAgentAdapter({ host, device, folder: "../other" })).toThrow(
      "unsupported_capability",
    );
  });

  it.each([
    ["apps"],
    ["tap", "10", "20"],
    ["swipe", "1", "2", "3", "4", "250"],
    ["keyboard", "a b; $(id)"],
    ["home"],
  ])("binds %s to a fixed phone using literal argv", async (...args) => {
    harbor.exec.mockResolvedValueOnce({ stdout: "reply" });
    expect(await adapter.run(args)).toEqual({ stdout: "reply" });
    expect(harbor.exec).toHaveBeenCalledWith(
      "harbor-x86sim",
      [...prefix, ...args],
      expect.anything(),
    );
  });

  it("keeps disconnect pending until a TERM-resistant Harbor command exits", async () => {
    const real = await vi.importActual<typeof NodeChildProcess>("node:child_process");
    const started = Promise.withResolvers<void>();
    let processHandle: NodeChildProcess.ChildProcess | undefined;
    let exited = false;
    harbor.exec.mockImplementationOnce((_file, _args, options) => {
      const pending = NodeUtil.promisify(real.execFile)(
        process.execPath,
        [
          "-e",
          'process.on("SIGTERM", () => {}); process.stdin.resume(); process.stdout.write("ready");',
        ],
        options,
      );
      processHandle = pending.child;
      pending.child.stdout!.once("data", () => started.resolve());
      pending.child.once("close", () => {
        exited = true;
      });
      return pending;
    });
    const command = expect(adapter.run(["home"])).rejects.toMatchObject({
      code: "device_disconnected",
    });
    try {
      await started.promise;
      await adapter.disconnect();
      expect(exited).toBe(true);
      await command;
    } finally {
      processHandle?.stdin?.end();
    }
  });

  it("installs only a simulator directory with a real plist and bundle-local executable", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "x86sim-install-"));
    try {
      const app = NodePath.join(root, "Veyr Debug.app");
      const install = () => adapter.run(["install", app]);
      const info = (platform: string, name = "Veyr") =>
        NodeFSP.writeFile(
          NodePath.join(app, "Info.plist"),
          `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>${name}</string>
         <key>CFBundleIdentifier</key><string>${appId}</string>
         <key>CFBundleSupportedPlatforms</key><array><string>${platform}</string></array></dict></plist>`,
        );
      await NodeFSP.mkdir(app);
      await expect(install()).rejects.toMatchObject(unsupported);
      await info("iPhoneSimulator");
      await expect(install()).rejects.toMatchObject(unsupported);
      const exe = NodePath.join(app, "Veyr");
      await NodeFSP.symlink(process.execPath, exe);
      await expect(install()).rejects.toMatchObject(unsupported);
      await NodeFSP.unlink(exe);
      await NodeFSP.writeFile(exe, "executable", { mode: 0o755 });
      await info("iPhoneOS");
      await expect(install()).rejects.toMatchObject(unsupported);
      await info("iPhoneSimulator", "../Veyr");
      await expect(install()).rejects.toMatchObject(unsupported);
      expect(harbor.exec).not.toHaveBeenCalled();
      await info("iPhoneSimulator");
      await install();
      expect(harbor.exec).toHaveBeenCalledWith(
        "harbor-x86sim",
        [...prefix, "install", app],
        expect.anything(),
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe("console ownership and guest correlation", () => {
  it("ignores wrapper PIDs, parses a split guest record and checks foreground against app-state", async () => {
    harbor.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.write(`host pid: ${hostPid}\nother.app: 321\nLaunched ${appId} (pi`);
        child.stdout.write(`d ${guestPid}) launch-id=launch-1\r\n`);
      });
      return child;
    });
    const env = ["--env", "VEYR_PRESENTATION_DIAGNOSTICS=1", "--env", "VEYR_SPATIAL_DIAGNOSTICS=1"];
    const opened = await adapter.run(["open", "--relaunch", appId, ...env]);
    expect(harbor.spawn).toHaveBeenCalledWith(
      "harbor-x86sim",
      [...prefix, "launch", "--terminate-running-process", "--console", "--oslog", ...env, appId],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(harbor.exec).toHaveBeenCalledWith(
      "harbor-x86sim",
      [...prefix, "app-state", "--json", appId],
      expect.anything(),
    );
    const observed = {
      schema: 1,
      appId,
      launchId: "launch-1",
      pid: guestPid,
      running: true,
      foreground: true,
    };
    expect(opened).toEqual(observed);
    harbor.exec.mockResolvedValueOnce(state(guestPid, false));
    expect(await adapter.run(status)).toEqual({ ...observed, foreground: false });
    harbor.exec.mockResolvedValueOnce(state(hostPid));
    expect(await adapter.run(status)).toEqual({ ...observed, running: false, foreground: false });
  });

  it("keeps early guest output and console arrays but excludes foreign OSLog thread IDs", async () => {
    harbor.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stderr.write(`OSLog Veyr[${guestPid}:abc] started\nOSLog Other[42:0xabc] foreign\n`);
        child.stdout.write(`starting up\n${appId}: ${guestPid}\nsamples=[1]\n`);
        child.stderr.write(
          `OSLog Other[42:0xabc] still foreign\nOSLog Veyr[${guestPid}:0xabc] ready\n`,
        );
      });
      return child;
    });
    const { launchId } = decodeStatus(await adapter.run(["open", appId]));
    expect(await adapter.run(logs(launchId!))).toEqual({
      schema: 1,
      launchId,
      complete: true,
      lines: [
        `OSLog Veyr[${guestPid}:abc] started`,
        "starting up",
        "samples=[1]",
        `OSLog Veyr[${guestPid}:0xabc] ready`,
      ],
    });
  });

  it("keeps launch logs separate across relaunch, filters foreign PIDs and rejects unknown IDs", async () => {
    const open = async (...flags: string[]) =>
      decodeStatus(await adapter.run(["open", appId, ...flags]));
    const first = await open();
    child.stdout.write("old console\n");
    child.stderr.write(`OSLog Veyr[${guestPid}:abc] old\nOSLog Other[42:abc] foreign\n`);
    child.stdout.write(`pid=${hostPid} unrelated\n`);
    const previous = child;
    const next = new Launcher(hostPid + 1);
    harbor.spawn.mockImplementationOnce(() => {
      child = next;
      queueMicrotask(() => child.stderr.write(`guest PID: ${guestPid}\nnew log\n`));
      return next;
    });
    const second = await open("--relaunch");
    expect(process.kill).toHaveBeenCalledWith(-previous.pid, "SIGTERM");
    expect(first.launchId).not.toBe(second.launchId);
    expect(decodeLogs(await adapter.run(logs(first.launchId!)))).toEqual({
      schema: 1,
      complete: true,
      launchId: first.launchId,
      lines: ["old console", `OSLog Veyr[${guestPid}:abc] old`],
    });
    expect(await adapter.run(logs(second.launchId!).slice(0, -1))).toEqual({
      schema: 1,
      complete: true,
      launchId: second.launchId,
      lines: ["new log"],
    });
    await expect(adapter.run(logs("../foreign"))).rejects.toMatchObject({
      code: "target_not_found",
    });
  });

  it("stops the console on failed initial guest correlation", async () => {
    harbor.exec.mockResolvedValueOnce(state(hostPid));
    await expect(adapter.run(["open", appId])).rejects.toMatchObject({ code: "identity_conflict" });
    expect(process.kill).toHaveBeenCalledWith(-hostPid, "SIGTERM");
    expect(await adapter.run(status)).toMatchObject({ pid: null, running: false });
  });

  it("does not fall back to child.pid if the launcher exits before announcing", async () => {
    harbor.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stderr.write(`host pid: ${hostPid}\n`);
        child.exit(1);
      });
      return child;
    });
    await expect(adapter.run(["open", appId])).rejects.toMatchObject({ code: "unavailable" });
    expect(harbor.exec).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalledWith(-hostPid, "SIGTERM");
  });

  it.each(["close", "disconnect"])(
    "reaps the host process group exactly once on %s",
    async (action) => {
      await adapter.run(["open", appId]);
      await (action === "close" ? adapter.run(["close"]) : adapter.disconnect());
      await adapter.disconnect();
      expect(vi.mocked(process.kill).mock.calls).toEqual([
        [-hostPid, "SIGTERM"],
        [-hostPid, "SIGKILL"],
      ]);
      expect(child.exited).toBe(true);
      await expect(adapter.run(status)).rejects.toMatchObject({
        mobile: { code: "device_disconnected", sessionEnded: true },
      });
    },
  );

  it("kills a group member that ignores TERM and outlives the wrapper's stdio", async () => {
    await adapter.run(["open", appId]);
    let descendantAlive = true;
    vi.mocked(process.kill).mockImplementation((pid, signal) => {
      expect(pid).toBe(-hostPid);
      if (signal === "SIGTERM") child.exit();
      if (signal === "SIGKILL") descendantAlive = false;
      return true;
    });
    await adapter.disconnect();
    expect(child.exited).toBe(true);
    expect(descendantAlive).toBe(false);
  });

  it.each(["credentials_expired", "stale_service", "unmapped_identity", "ambiguous_identity"])(
    "ends the binding and reaps the console when the host reports %s",
    async (cause) => {
      await adapter.run(["open", appId]);
      host.screenshot.mockReturnValueOnce(
        Effect.fail(
          new DeviceOperationError({
            operation: "screenshot",
            reason: "hub_rejected",
            cause,
          }),
        ),
      );
      const ended = { mobile: { code: "device_disconnected", sessionEnded: true } };
      await expect(adapter.run(["screenshot"])).rejects.toMatchObject(ended);
      expect(child.exited).toBe(true);
      await expect(adapter.run(["home"])).rejects.toMatchObject(ended);
      expect(harbor.exec).toHaveBeenCalledTimes(1);
    },
  );

  it("interrupts an unannounced launch and escalates if SIGTERM is ignored", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = Promise.withResolvers<void>();
    harbor.spawn.mockImplementationOnce(() => {
      started.resolve();
      return child;
    });
    vi.mocked(process.kill).mockImplementationOnce(() => true);
    const opening = expect(adapter.run(["open", appId])).rejects.toMatchObject({
      code: "device_disconnected",
    });
    await started.promise;
    const closing = adapter.disconnect();
    await vi.advanceTimersByTimeAsync(1500);
    await Promise.all([opening, closing]);
    expect(process.kill).toHaveBeenNthCalledWith(1, -hostPid, "SIGTERM");
    expect(process.kill).toHaveBeenNthCalledWith(2, -hostPid, "SIGKILL");
  });
});

it("normalizes the bound host's tall PNG before encoding the screenshot", async () => {
  function chunk(name: string, data: Buffer) {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(name, 4);
    data.copy(result, 8);
    result.writeUInt32BE(NodeZlib.crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(2000, 4);
  header[8] = 8;
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(Buffer.alloc(4000))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  host.screenshot.mockReturnValueOnce(Effect.succeed(new Uint8Array(bytes)));
  const result = await adapter.run(["screenshot"]);
  expect(host.screenshot).toHaveBeenCalledExactlyOnceWith(device);
  expect(result).toMatchObject({
    device,
    screenshot: { mimeType: "image/png", width: 1, height: 1600 },
  });
  if (!result || !("screenshot" in result)) throw new Error("Missing screenshot");
  expect(Buffer.from(result.screenshot.data, "base64").readUInt32BE(20)).toBe(1600);
  expect(harbor.exec).not.toHaveBeenCalled();
});
