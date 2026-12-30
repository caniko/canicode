import type { DeviceMobileError, DeviceMobileLogs } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bound adb requires argv, cancellation and a hard output cap.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import type { SessionCommandBackend } from "./AgentDeviceShim.ts";
import { captureAndroidLogs, type AndroidLaunch } from "./AndroidLogCapture.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const transportLost =
  /device (?:['"][^'"]+['"] )?(?:not found|offline|unauthorized|disconnected)|no devices?\/emulators?|transport (?:error|closed)|error: closed|connection (?:reset|closed)|broken pipe|protocol fault|failed to read response/i;
const disconnected = {
  code: "device_disconnected",
  retryable: true,
  sessionEnded: true,
} satisfies DeviceMobileError;
const invalid = {
  code: "invalid_request",
  retryable: false,
  sessionEnded: false,
} satisfies DeviceMobileError;
const failed = {
  code: "internal",
  retryable: true,
  sessionEnded: false,
} satisfies DeviceMobileError;
const busy = {
  code: "device_busy",
  retryable: true,
  sessionEnded: false,
} satisfies DeviceMobileError;

export interface AndroidSessionBinding {
  /** Resolved by the host, never the selection key or a launcher argument. */
  readonly serial: string;
  readonly hostId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly leaseHeld: () => boolean;
  readonly runAdb?: (
    argv: readonly string[],
    options: { signal: AbortSignal; timeout: number; maxBuffer: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

function checkPackage(packageId: string) {
  // adb shell joins argv on the device even though execFile uses no host shell.
  if (
    packageId.length > 255 ||
    !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageId)
  ) {
    throw invalid;
  }
}

function windowState(activities: string, windows: string, appId: string | null) {
  const keyguard =
    /\b(?:isKeyguardShowing|mKeyguardShowing|showingLockscreen|mShowingLockscreen|isStatusBarKeyguard)\s*[:=]\s*(true|false)\b/gi;
  const states = [...activities.matchAll(keyguard), ...windows.matchAll(keyguard)];
  const locked = !states.length || states.some((state) => state[1]!.toLowerCase() === "true");
  const resumed =
    /\btopResumedActivity\s*[:=](.*)/.exec(activities) ??
    /\b(?:mResumedActivity|ResumedActivity|Resumed)\s*[:=](.*)/.exec(activities);
  const focus = /\bmCurrentFocus\s*=(.*)/.exec(windows);
  // A system prompt may own focus while the app remains resumed underneath it.
  const targets = [resumed, focus].filter((match) => match !== null);
  const foreground =
    !locked &&
    targets.length > 0 &&
    targets.every((match) => /\s([A-Za-z0-9_.]+)\//.exec(match[1]!)?.[1] === appId);
  return { locked, foreground };
}

/** One instance per leased launcher. No command accepts transport or session flags. */
export class AndroidSessionLaunch implements SessionCommandBackend {
  readonly platform = "android";
  readonly signal: AbortSignal;
  readonly #binding: AndroidSessionBinding;
  readonly #seen = new Set<number>();
  #appId: string | null = null;
  #launch: AndroidLaunch | null = null;
  #launching = false;
  #lost = false;

  constructor(binding: AndroidSessionBinding) {
    if (!binding.serial.trim() || binding.serial !== binding.serial.trim()) throw invalid;
    this.#binding = { ...binding };
    this.signal = binding.signal;
  }

  #check() {
    if (this.#lost || this.signal.aborted) throw disconnected;
    if (!this.#binding.leaseHeld()) throw busy;
  }

  async #adb(args: readonly string[], maxBuffer = 1024 * 1024, deadline = Infinity) {
    this.#check();
    const timeout = Math.min(3000, Math.ceil(deadline - performance.now()));
    if (timeout <= 0) throw failed;
    const { serial, runAdb } = this.#binding;
    const argv = ["-s", serial, ...args];
    const options = { signal: this.signal, timeout, maxBuffer };
    let output;
    try {
      output = await (runAdb ? runAdb(argv, options) : exec("adb", argv, options));
    } catch (error) {
      const { code, stderr, stdout, message } = error as Error & {
        code?: number | string;
        stdout?: string;
        stderr?: string;
      };
      if (
        this.signal.aborted ||
        code === "EPIPE" ||
        code === "ECONNRESET" ||
        transportLost.test(stderr || message)
      ) {
        this.#lost = true;
        throw disconnected;
      }
      this.#check();
      if (code === 1 && args[1] === "pidof" && !stdout && !stderr) return "";
      if (code === 1 && args[1] === "cat" && stderr?.includes("No such file")) return "";
      throw failed;
    }
    if (transportLost.test(output.stderr)) this.#lost = true;
    this.#check();
    if (performance.now() >= deadline) throw failed;
    return output.stdout;
  }

  async #pid(packageId: string, deadline?: number) {
    const value = (await this.#adb(["shell", "pidof", packageId], 1024, deadline)).trim();
    if (!value) return null;
    if (!/^[1-9]\d{0,8}$/.test(value)) throw failed;
    return Number(value);
  }

  async #generation(pid: number, deadline?: number) {
    const stat = await this.#adb(["shell", "cat", `/proc/${pid}/stat`], 4096, deadline);
    if (!stat) return null;
    // comm can contain spaces and parentheses. The first field after ')' is field 3.
    const ticks = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/, 20)[19];
    if (!stat.startsWith(`${pid} (`) || !ticks || !/^\d+$/.test(ticks)) throw failed;
    return `${pid}:${ticks}`;
  }

  /** Supply the verified install receipt before pre-launch status/debug-file calls. */
  installed(packageId: string) {
    checkPackage(packageId);
    this.#check();
    if (this.#launching) throw busy;
    this.#appId = packageId;
    this.#launch = null;
  }

  async relaunch(packageId: string, open?: (timeout: number) => Promise<void>) {
    this.installed(packageId);
    this.#launching = true;
    const deadline = performance.now() + 10_000;
    const shell = (...args: string[]) => this.#adb(["shell", ...args], 4096, deadline);
    try {
      const prior = await this.#pid(packageId, deadline);
      if (prior !== null) this.#seen.add(prior);
      const startedAt = DateTime.nowUnsafe().epochMilliseconds;
      const logBoundary = (await shell("date", "+%s.%N")).trim();
      if (!/^\d{10}\.\d{9}$/.test(logBoundary)) throw failed;
      if (open) {
        // The bound CLI must start the automation session and the app together.
        // Running am start as well would invalidate the launch boundary.
        this.#check();
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw failed;
        await open(remaining);
        this.#check();
      } else {
        await shell("am", "force-stop", "--user", "current", packageId);
        const start = await shell(
          "am",
          "start",
          "--user",
          "current",
          "-a",
          "android.intent.action.MAIN",
          "-c",
          "android.intent.category.LAUNCHER",
          "-p",
          packageId,
        );
        if (/^Error|Activity not started/m.test(start)) throw failed;
      }
      while (performance.now() < deadline) {
        const pid = await this.#pid(packageId, deadline);
        if (pid !== null && !this.#seen.has(pid)) {
          const processGeneration = await this.#generation(pid, deadline);
          if (processGeneration !== null) {
            this.#seen.add(pid);
            this.#launch = {
              launchId: SecureRandom.uuidV4Unsafe(),
              pid,
              processGeneration,
              logBoundary,
              packageId,
              startedAt,
            };
            return { schema: 1 as const, appId: packageId, ...this.#launch };
          }
        }
        await Effect.runPromise(Effect.sleep("100 millis"));
      }
      throw failed;
    } finally {
      this.#launching = false;
    }
  }

  async status() {
    this.#check();
    if (this.#launching) throw busy;
    const appId = this.#appId;
    const launch = this.#launch;
    // Veyr allows one second including launcher startup and socket I/O. Probe the
    // recorded PID in parallel; never extend the sample deadline for a slow probe.
    const deadline = performance.now() + 900;
    const [pid, generation, activities, windows] = await Promise.all([
      appId ? this.#pid(appId, deadline) : null,
      launch ? this.#generation(launch.pid, deadline) : null,
      this.#adb(["shell", "dumpsys", "activity", "activities"], undefined, deadline),
      this.#adb(["shell", "dumpsys", "window"], undefined, deadline),
    ]);
    const running =
      pid !== null && (!launch || (pid === launch.pid && generation === launch.processGeneration));
    this.#check();
    if (this.#launching || launch !== this.#launch || appId !== this.#appId) throw busy;
    if (pid !== null) this.#seen.add(pid);
    const { locked, foreground } = windowState(activities, windows, appId);
    return {
      schema: 1 as const,
      platform: this.platform,
      hostId: this.#binding.hostId,
      sessionId: this.#binding.sessionId,
      leaseHeld: true,
      sessionOwned: true,
      healthy: true,
      renderer: null,
      locked,
      appId,
      launchId: launch?.launchId ?? null,
      launchedAtMs: launch?.startedAt ?? null,
      pid: running ? pid : null,
      running,
      foreground: running && foreground,
    };
  }

  async logs(request: { launchId: string; pid: number; launchedAtMs: number }) {
    const launch = this.#launch;
    if (
      !launch ||
      request.launchId !== launch.launchId ||
      request.pid !== launch.pid ||
      request.launchedAtMs !== launch.startedAt
    )
      throw invalid;
    const result = await captureAndroidLogs(launch, (args, cap) => this.#adb(args, cap));
    if (
      (await this.#generation(launch.pid)) !== launch.processGeneration ||
      this.#launch !== launch
    ) {
      throw invalid;
    }
    return result;
  }

  async mobileLogs(launchId: string): Promise<DeviceMobileLogs> {
    const launch = this.#launch;
    if (!launch || launchId !== launch.launchId) throw invalid;
    const { complete, lines } = await this.logs({
      launchId,
      pid: launch.pid,
      launchedAtMs: launch.startedAt,
    });
    return { schema: 1, launchId, complete, lines: lines.map((line) => line.text) };
  }
}
