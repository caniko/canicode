// @effect-diagnostics-next-line nodeBuiltinImport:off - Harbor uses a detached process group and independently drained console pipes.
import * as NodeChildProcess from "node:child_process";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { deviceDeadline } from "./DeviceDeadline.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The console owns exclusive mode-0600 log files beyond a command lifetime.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Bundle and console paths are native arguments of the Harbor process.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  type DeviceMobileCapability,
  type DeviceMobileError,
  type DeviceMobileLogs,
  type DeviceMobileStatus,
  DeviceOperationError,
  type DeviceSummary,
  type DeviceToolScreenshotResult,
  DeviceToolUnavailableError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { normalizeScreenshotPng } from "./ScreenshotNormalizer.ts";
import type { X86SimDeviceHost } from "./X86SimDeviceHost.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const capabilities = Object.freeze([
  "mobile.status",
  "mobile.logs",
] as const satisfies readonly DeviceMobileCapability[]);
const commands = Object.freeze([
  "help",
  "apps",
  "install <simulator.app>",
  "open [--relaunch] [--env KEY=1] <bundleId>",
  "screenshot",
  "mobile status --json",
  "mobile logs --launch-id ID --json",
  "tap X Y",
  "swipe X1 Y1 X2 Y2 [duration]",
  "keyboard TEXT",
  "home",
  "close",
]);
const diagnostics = Object.freeze([
  "VEYR_PRESENTATION_DIAGNOSTICS=1",
  "VEYR_SPATIAL_DIAGNOSTICS=1",
]);
const bundleId = /^[a-zA-Z0-9][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9][a-zA-Z0-9-]*)+$/;
const isDeviceError = Schema.is(DeviceOperationError);
const isToolFailure = Schema.is(DeviceToolUnavailableError);
const isAppState = Schema.is(
  Schema.Struct({
    bundleId: Schema.optionalKey(Schema.String),
    pid: Schema.optionalKey(Schema.NullOr(Schema.Int)),
    running: Schema.Boolean,
    foreground: Schema.Boolean,
  }),
);

function failure(code: Exclude<DeviceMobileError["code"], "unsupported_capability">) {
  const sessionEnded = code === "device_disconnected";
  const retryable = sessionEnded || code === "device_busy" || code === "unavailable";
  const mobile: DeviceMobileError = sessionEnded
    ? { code, sessionEnded: true, retryable }
    : { code, sessionEnded: false, retryable };
  return Object.assign(new DeviceToolUnavailableError({ reason: code, mobile }), { code });
}

// The mobile error union can name only the three mobile extensions, not e.g. camera.
function unsupported(capability?: DeviceMobileCapability): never {
  const code = "unsupported_capability";
  const mobile =
    capability && ({ code, capability, retryable: false, sessionEnded: false } as const);
  throw Object.assign(new DeviceToolUnavailableError({ reason: code, mobile }), { code });
}

function parseOpen(args: readonly string[]) {
  let appId: string | undefined;
  let relaunch = false;
  const env = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--relaunch" && !relaunch) {
      relaunch = true;
    } else if (arg === "--env") {
      const assignment = args[++i];
      if (!assignment || !diagnostics.includes(assignment) || env.has(assignment)) unsupported();
      env.add(assignment);
    } else if (!appId && arg.length <= 255 && bundleId.test(arg)) {
      appId = arg;
    } else {
      unsupported();
    }
  }
  if (!appId) unsupported();
  return { appId, env: [...env].flatMap((value) => ["--env", value]) };
}

// plistlib handles both XML and binary Xcode plists. No user text in the program,
// no shell, PYTHONPATH, site initialization or lookup in the bundle directory.
const inspectBundle = `
import os, plistlib, stat, sys
root = sys.argv[1]
with open(os.path.join(root, 'Info.plist'), 'rb') as f:
    info = plistlib.load(f)
name = info['CFBundleExecutable']
if not name or os.path.basename(name) != name or name in ('.', '..'):
    sys.exit(1)
exe = os.lstat(os.path.join(root, name))
if not stat.S_ISREG(exe.st_mode) or not exe.st_mode & 0o111:
    sys.exit(1)
if info.get('CFBundleSupportedPlatforms') != ['iPhoneSimulator'] or info.get('DTPlatformName', 'iphonesimulator') != 'iphonesimulator':
    sys.exit(1)
print(info['CFBundleIdentifier'], end='')
`;

async function simulatorApp(arg: string, signal: AbortSignal) {
  if (arg.startsWith("-") || !arg.endsWith(".app") || arg.includes("\0")) unsupported();
  const path = NodePath.resolve(arg);
  try {
    if (!(await NodeFSP.lstat(path)).isDirectory()) unsupported();
    const plist = await NodeFSP.lstat(NodePath.join(path, "Info.plist"));
    if (!plist.isFile() || plist.size > 1024 * 1024) unsupported();
    const { stdout } = await exec("python3", ["-IS", "-c", inspectBundle, path], {
      signal,
      timeout: 5000,
      maxBuffer: 4096,
    });
    if (!bundleId.test(stdout)) unsupported();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).syscall === "spawn python3") throw failure("unavailable");
    unsupported();
  }
  return path;
}

interface Guest {
  readonly appId: string;
  readonly pid: number;
  readonly launchId: string;
}

function announcement(line: string, appId: string): Guest | undefined {
  // Match a whole launcher record, never a wrapper PID, a diagnostic substring or child.pid.
  const match =
    /^(?:(?:Launched )?([\w.-]+)(?:: | \(pid[=: ]+| with pid )|guest[ _-]pid[=: ]+)([1-9]\d{0,9})\)?(?: launch[-_]id[=: ]+([a-z0-9][\w.-]*))?$/i.exec(
      line,
    );
  if (!match || (match[1] && match[1] !== appId) || Number(match[2]) > 0x7fffffff) return;
  return { appId, pid: Number(match[2]), launchId: match[3] ?? SecureRandom.uuidV4Unsafe() };
}

function belongsToGuest(line: string, pid: number) {
  // Plain console output is scoped by the launch pipe. OSLog may also carry a
  // process[pid:thread] or explicit pid field; never accept another process's tag.
  const tag = /(?:^|\s)[\w.-]+\[(\d+)(?::(?:0x)?[a-f\d]+)?\]|\bpid["']?\s*[:= ]\s*(\d+)\b/i.exec(
    line,
  );
  return !tag || Number(tag[1] ?? tag[2]) === pid;
}

function signalGroup(hostPid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-hostPid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

// One private, ordered transcript per invocation. Both pipes must keep draining
// after the retention limit, otherwise a verbose guest can block in write().
class ConsoleLaunch {
  readonly ready = Promise.withResolvers<Guest>();
  readonly #closed = Promise.withResolvers<void>();
  readonly #path: string;
  #hostPid: number | undefined;
  #written = Promise.resolve();
  #remaining = 2 * 1024 * 1024;
  #complete = true;
  #stopping?: Promise<void>;

  constructor(
    child: NodeChildProcess.ChildProcess &
      Pick<NodeChildProcess.ChildProcessWithoutNullStreams, "stdout" | "stderr">,
    appId: string,
    path: string,
  ) {
    this.#hostPid = child.pid;
    this.#path = path;
    let guest: Guest | undefined;
    let early: string[] = [];
    const cancelDeadline = deviceDeadline(15_000, () => this.ready.reject(failure("unavailable")));
    const failed = () => {
      this.#complete = false;
      if (!guest) this.ready.reject(failure("unavailable"));
    };
    child.once("error", failed);
    child.once("close", (code) => {
      cancelDeadline();
      // The wrapper's close says nothing about descendants with redirected stdio.
      this.#killRemaining();
      if (!guest || (!this.#stopping && code !== 0)) failed();
      this.#closed.resolve();
    });

    // The pipes are independent: the first guest messages can precede the PID
    // on the other pipe. Charge them to the same retention limit as later lines.
    const capture = (lines: string[]) => {
      const output: string[] = [];
      for (const line of lines) {
        if (!guest) {
          guest = announcement(line, appId);
          if (!guest) {
            early.push(line);
            continue;
          }
          cancelDeadline();
          for (const saved of early) {
            if (belongsToGuest(saved, guest.pid)) output.push(saved);
          }
          early = [];
          this.ready.resolve(guest);
        } else if (belongsToGuest(line, guest.pid)) {
          output.push(line);
        }
      }
      if (output.length) this.#append(output.join("\n") + "\n");
    };
    for (const stream of [child.stdout, child.stderr]) {
      let partial = "";
      stream.setEncoding("utf8");
      stream.on("error", failed);
      stream.on("data", (text: string) => {
        if (this.#remaining < 0) return;
        this.#remaining -= Buffer.byteLength(text);
        if (this.#remaining < 0) {
          partial = "";
          failed();
          return;
        }
        const lines = (partial + text).split(/\r?\n/);
        partial = lines.pop()!;
        capture(lines);
      });
      stream.on("end", () => {
        if (partial) capture([partial]);
      });
    }
  }

  #append(text: string) {
    this.#written = this.#written
      .then(() => NodeFSP.appendFile(this.#path, text, { mode: 0o600 }))
      .catch(() => {
        this.#complete = false;
      });
  }

  async logs(launchId: string): Promise<DeviceMobileLogs> {
    const read = this.#written.then(() => NodeFSP.readFile(this.#path, "utf8"));
    this.#written = read.then(
      () => undefined,
      () => {
        this.#complete = false;
      },
    );
    const text = await read;
    return {
      schema: 1,
      launchId,
      complete: this.#complete,
      lines: text ? text.slice(0, -1).split("\n") : [],
    };
  }

  stop() {
    return (this.#stopping ??= this.#terminate());
  }

  #killRemaining() {
    if (!this.#hostPid) return;
    signalGroup(this.#hostPid, "SIGKILL");
    this.#hostPid = undefined;
  }

  async #terminate() {
    const hostPid = this.#hostPid;
    if (hostPid) {
      signalGroup(hostPid, "SIGTERM");
      const cancelDeadline = deviceDeadline(1500, () => this.#killRemaining());
      await this.#closed.promise;
      cancelDeadline();
    }
    await this.#written;
  }
}

interface Binding {
  readonly host: Pick<X86SimDeviceHost, "screenshot">;
  readonly device: DeviceSummary;
  readonly folder: string;
  readonly signal?: AbortSignal;
}

/** One instance per authenticated launcher binding. No target is read from agent argv. */
export class X86SimAgentAdapter {
  readonly capabilities = capabilities;
  readonly #host: Binding["host"];
  readonly #device: DeviceSummary;
  readonly #prefix: readonly string[];
  readonly #session = new AbortController();
  readonly #launches = new Map<string, ConsoleLaunch>();
  #directory?: string;
  #console?: ConsoleLaunch;
  #guest?: Guest;
  #pending: Promise<unknown> | undefined;
  #shutdown?: Promise<void>;

  constructor({ host, device, folder, signal }: Binding) {
    if (
      device.platform !== "ios" ||
      device.physical !== false ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(device.id) ||
      !/^device-a64[A-Za-z0-9._-]*$/.test(folder)
    )
      unsupported();
    if (signal?.aborted) this.#session.abort();
    else signal?.addEventListener("abort", () => this.#session.abort(), { once: true });
    this.#host = host;
    this.#device = Object.freeze({ ...device });
    this.#prefix = ["exec", "--", "x86sim", "--phone", folder];
  }

  async #command(...args: string[]) {
    const { signal } = this.#session;
    signal.throwIfAborted();
    // execFile's signal option rejects before the child exits. Kill directly so
    // the command stays pending until close and retirement retains the lease.
    const command = exec("harbor-x86sim", [...this.#prefix, ...args], {
      killSignal: "SIGKILL",
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    const cancel = () => command.child.kill("SIGKILL");
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const { stdout } = await command;
      return { stdout };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  async #status(guest?: Guest): Promise<DeviceMobileStatus> {
    if (!guest) {
      return {
        schema: 1,
        appId: null,
        pid: null,
        launchId: null,
        running: false,
        foreground: false,
      };
    }
    const { stdout } = await this.#command("app-state", "--json", guest.appId);
    const state: unknown = JSON.parse(stdout);
    if (
      !isAppState(state) ||
      (state.running && (!state.pid || state.pid < 0)) ||
      (state.bundleId !== undefined && state.bundleId !== guest.appId)
    ) {
      throw failure("invalid_schema");
    }
    const running = state.running && state.pid === guest.pid;
    return { schema: 1, ...guest, running, foreground: running && state.foreground };
  }

  async #open(args: readonly string[]) {
    const { appId, env } = parseOpen(args);
    this.#directory ??= await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "canicode-x86sim-"));
    const path = NodePath.join(this.#directory, `${SecureRandom.uuidV4Unsafe()}.log`);
    await NodeFSP.writeFile(path, "", { flag: "wx", mode: 0o600 });
    await this.#console?.stop();
    this.#session.signal.throwIfAborted();
    const child = NodeChildProcess.spawn(
      "harbor-x86sim",
      [
        ...this.#prefix,
        "launch",
        "--terminate-running-process",
        "--console",
        "--oslog",
        ...env,
        appId,
      ],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const launch = new ConsoleLaunch(child, appId, path);
    this.#console = launch;
    try {
      const guest = await launch.ready.promise;
      if (this.#launches.has(guest.launchId)) throw failure("identity_conflict");
      const status = await this.#status(guest);
      if (!status.running) throw failure("identity_conflict");
      this.#launches.set(guest.launchId, launch);
      this.#guest = guest;
      return status;
    } catch (error) {
      await launch.stop();
      await NodeFSP.rm(path);
      throw error;
    }
  }

  async #capture() {
    const bytes = await Effect.runPromise(this.#host.screenshot(this.#device), {
      signal: this.#session.signal,
    });
    return Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** The shim normalizes raw pixels once, retaining the original dimensions. */
  capture() {
    return this.#run(() => this.#capture());
  }

  async #screenshot(): Promise<DeviceToolScreenshotResult> {
    const { png, width, height } = await normalizeScreenshotPng(await this.#capture());
    return {
      device: this.#device,
      screenshot: { mimeType: "image/png", data: png.toString("base64"), width, height },
    };
  }

  async #dispatch([command, ...args]: readonly string[]) {
    switch (command) {
      case "help":
        if (args.length === 1 && args[0]) {
          const matching = commands.filter((usage) => usage.split(" ", 1)[0] === args[0]);
          if (!matching.length) unsupported();
          return { commands: matching, capabilities, diagnostics };
        }
        if (args.length) unsupported();
        return { commands, capabilities, diagnostics };
      case "--help":
      case "capabilities":
        if (args.length) unsupported();
        return { commands, capabilities, diagnostics };
      case "apps":
      case "home":
        if (args.length) unsupported();
        return this.#command(command);
      case "install":
        if (args.length !== 1) unsupported();
        return this.#command("install", await simulatorApp(args[0]!, this.#session.signal));
      case "open":
        return this.#open(args);
      case "screenshot":
        if (args.length) unsupported();
        return this.#screenshot();
      case "mobile":
        if (args[0] === "debug-file") unsupported("mobile.debug-file");
        if (args[0] === "status") {
          if (args.length !== 2 || args[1] !== "--json") unsupported("mobile.status");
          return this.#status(this.#guest);
        }
        if (args[0] === "logs") {
          // DeviceMobileCommand omits the optional CLI rendering flag.
          if (
            args[1] !== "--launch-id" ||
            !args[2] ||
            args[2].startsWith("-") ||
            !(args.length === 3 || (args.length === 4 && args[3] === "--json"))
          )
            unsupported("mobile.logs");
          const launch = this.#launches.get(args[2]);
          if (!launch) throw failure("target_not_found");
          return launch.logs(args[2]);
        }
        unsupported();
      case "tap":
      case "swipe":
        if (
          (command === "tap" ? args.length !== 2 : args.length !== 4 && args.length !== 5) ||
          !args.every((value) => /^\d{1,5}(?:\.\d{1,6})?$/.test(value))
        )
          unsupported();
        return this.#command(command, ...args);
      case "keyboard":
        if (args.length !== 1 || !args[0] || args[0].startsWith("-") || args[0].includes("\0"))
          unsupported();
        return this.#command(command, args[0]);
      default:
        unsupported();
    }
  }

  async run(argv: readonly string[]) {
    if (argv.length === 1 && argv[0] === "close") return this.disconnect();
    return this.#run(() => this.#dispatch(argv));
  }

  async #run<A>(dispatch: () => Promise<A>) {
    if (this.#session.signal.aborted) throw failure("device_disconnected");
    if (this.#pending) throw failure("device_busy");
    try {
      const pending = dispatch();
      this.#pending = pending;
      const result = await pending;
      this.#session.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (
        isDeviceError(error) &&
        (error.cause === "credentials_expired" ||
          error.cause === "stale_service" ||
          error.cause === "unmapped_identity" ||
          error.cause === "ambiguous_identity")
      ) {
        await this.disconnect();
      }
      if (this.#session.signal.aborted) throw failure("device_disconnected");
      if (isToolFailure(error)) throw error;
      throw failure("unavailable");
    } finally {
      this.#pending = undefined;
    }
  }

  disconnect() {
    return (this.#shutdown ??= this.#dispose());
  }

  async #dispose() {
    this.#session.abort();
    await this.#console?.stop();
    await this.#pending?.catch(() => {});
    this.#launches.clear();
    if (this.#directory) await NodeFSP.rm(this.#directory, { recursive: true, force: true });
  }
}
