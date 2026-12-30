// @effect-diagnostics globalJsonInEffect:off - JSON string literals embed paths safely into generated JavaScript.
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The private Unix socket or named pipe must forcibly close active CLI connections.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Keep the trusted install receipt inside the session and drain the child on revocation.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import type {
  DeviceMobileCapability,
  DeviceMobileError,
  DeviceMobileLogs,
  DeviceMobileStatus,
  DevicePlatform,
} from "@t3tools/contracts";
import { DeviceToolUnavailableError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { deviceSelectionInstructions } from "../mcp/toolkits/device/instructions.ts";
import { AndroidDebugFileOp, type AndroidDebugMarker } from "./AndroidDebugFileOp.ts";
import { AndroidSessionLaunch, type AndroidSessionBinding } from "./AndroidSessionLaunch.ts";
import { normalizeScreenshotPng } from "./ScreenshotNormalizer.ts";

const SHIM_DIR = "device/bin";
const TARGETS_DIR = "device/targets";
const STALE_RUNTIME =
  "This agent-device command is out of date because T3 Code moved or updated its runtime. Call device_open again for a fresh one.";

const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

interface SessionStatus extends DeviceMobileStatus {
  readonly healthy: boolean;
  readonly renderer: string | null;
  readonly locked: boolean;
  readonly launchedAtMs: number | null;
}

/** One device_open binding. Abort on disconnect; omit unsupported capabilities. */
export interface SessionCommandBackend {
  readonly signal: AbortSignal;
  readonly platform: DevicePlatform;
  /** Recheck this generation after parsing the request and before dispatch. */
  validate?(): Promise<void>;
  invalidate?(): void;
  readonly android?: AndroidSessionLaunch;
  readonly pending?: Set<Promise<void>>;
  unconfirmedExit?(): void;
  status?(): Promise<SessionStatus>;
  logs?(launch: { launchId: string; pid: number; launchedAtMs: number }): Promise<{
    complete: boolean;
    lines: readonly { pid: number; timestampMs: number; text: string }[];
  }>;
  readonly debugMarker?: AndroidDebugMarker;
  screenshot?(): Promise<Buffer>;
  /** A restricted adapter owns all commands, including its own mobile launch history. */
  execute?(argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

export function androidSessionBackend(
  binding: Omit<AndroidSessionBinding, "runAdb"> & {
    runAdb(
      argv: readonly string[],
      options: { signal: AbortSignal; timeout: number; maxBuffer: number; stdin?: string },
    ): Promise<{ stdout: string; stderr: string }>;
  },
) {
  const android = new AndroidSessionLaunch(binding);
  return {
    android,
    status: () => android.status(),
    logs: (request) => android.logs(request),
    debugMarker: {
      sessionId: binding.sessionId,
      signal: binding.signal,
      serial: binding.serial,
      adbPath: "adb",
      runAdb: binding.runAdb,
      appId: "com.veyr.pandaclimber.smoke",
      debuggable: true,
      path: "files/veyr-spatial-diagnostics",
      value: "auto",
    },
  } satisfies Partial<SessionCommandBackend>;
}

const disconnected = {
  code: "device_disconnected",
  retryable: true,
  sessionEnded: true,
} satisfies DeviceMobileError;

const isToolFailure = Schema.is(DeviceToolUnavailableError);
class InvalidCommand extends Schema.TaggedError<InvalidCommand>()("InvalidCommand", {
  message: Schema.String,
}) {}
const isInvalidCommand = Schema.is(InvalidCommand);

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const isInstall = Schema.is(
  Schema.Struct({
    success: Schema.Literal(true),
    data: Schema.Struct({ platform: Schema.Literal("android"), appId: Schema.String }),
  }),
);

const isOpen = Schema.is(Schema.Struct({ success: Schema.Literal(true) }));

// Only the trusted CLI may supply the install receipt or initialize the daemon
// session. Keep both subprocesses inside the binding's revocation/drain path.
async function runAndroidCli(
  android: AndroidSessionLaunch,
  node: string,
  entry: string,
  targetArgs: readonly string[],
  args: readonly string[],
  timeout: number,
): Promise<unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  for (const key of Object.keys(env)) if (/^AGENT_DEVICE_/i.test(key)) delete env[key];
  android.signal.throwIfAborted();
  const command = exec(node, [entry, ...args, "--json", ...targetArgs], {
    env,
    timeout,
    killSignal: "SIGKILL",
  });
  const abort = () => command.child.kill("SIGKILL");
  android.signal.addEventListener("abort", abort, { once: true });
  try {
    const { stdout } = await command;
    android.signal.throwIfAborted();
    return JSON.parse(stdout);
  } finally {
    android.signal.removeEventListener("abort", abort);
  }
}

function unsupported(capability: DeviceMobileCapability): never {
  throw {
    code: "unsupported_capability",
    capability,
    retryable: false,
    sessionEnded: false,
  } satisfies DeviceMobileError;
}

async function mobileCommand(
  backend: SessionCommandBackend | undefined,
  marker: AndroidDebugFileOp | undefined,
  argv: readonly string[],
) {
  const [, command, flag, launchId, format] = argv;
  if (command === "status" && argv.length === 3 && flag === "--json") {
    if (!backend?.status) unsupported("mobile.status");
    return backend.status();
  }
  if (
    command === "logs" &&
    flag === "--launch-id" &&
    launchId &&
    launchId === launchId.trim() &&
    (argv.length === 4 || (argv.length === 5 && format === "--json"))
  ) {
    if (!backend?.status || !backend.logs) unsupported("mobile.logs");
    const launch = await backend.status();
    const { pid, launchedAtMs } = launch;
    if (launch.launchId !== launchId || pid === null || launchedAtMs === null) {
      throw new InvalidCommand({ message: "Unknown launch in this device session" });
    }
    backend.signal.throwIfAborted();
    const { complete, lines } = await backend.logs({ launchId, pid, launchedAtMs });
    const until = DateTime.nowUnsafe().epochMilliseconds;
    return {
      schema: 1,
      launchId,
      complete,
      lines: lines
        .filter(
          (line) =>
            line.pid === pid && line.timestampMs >= launchedAtMs && line.timestampMs <= until,
        )
        .map((line) => line.text),
    } satisfies DeviceMobileLogs;
  }
  if (command === "debug-file") {
    if (!backend?.status || !marker) unsupported("mobile.debug-file");
    const { appId } = await backend.status();
    if (backend.android && appId !== backend.debugMarker?.appId)
      throw new InvalidCommand({ message: "Expected the bound Android package" });
    backend.signal.throwIfAborted();
    return marker.execute(appId, argv.slice(2));
  }
  throw new InvalidCommand({ message: "Invalid mobile command or arguments" });
}

// Keep callbacks, ownership and the PNG decoder in the server, not in generated JS.
// Each launcher gets a private, non-reusable socket. Losing the server fails closed.
const bindings = new Map<string, () => void>();

async function bindSession(
  socket: string,
  cleanup: Effect.Effect<void>,
  dir: string,
  targetArgs: readonly string[],
  node: string,
  entryPath: string | undefined,
  backend?: SessionCommandBackend,
) {
  const pinned = new Set(targetArgs.filter((_, index) => index % 2 === 0));
  const android = backend?.android;
  let busy = false;
  let stock: { path: string; response: NodeHttp.ServerResponse; exited: () => void } | undefined;
  const marker =
    backend?.platform === "android" && backend.debugMarker
      ? new AndroidDebugFileOp(backend.debugMarker)
      : undefined;
  const server = NodeHttp.createServer(async (req, res) => {
    const json = (value: unknown) => res.end(JSON.stringify(value));
    let done: PromiseWithResolvers<void> | undefined;
    try {
      if (req.method !== "POST") throw new InvalidCommand({ message: "Expected POST" });
      if (stock && req.url === stock.path) {
        stock.exited();
        return json({ acknowledged: true });
      }
      const capture = req.url === "/png";
      const limit = capture ? 32 * 1024 * 1024 : 128 * 1024;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new InvalidCommand({ message: "Device request too large" });
        chunks.push(chunk);
      }
      if (bindings.get(dir) !== stop || backend?.signal.aborted)
        return json({ error: disconnected });
      const body = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
      let png: Buffer;
      if (capture) {
        png = body;
      } else {
        const argv: unknown = JSON.parse(body.toString());
        if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string")) {
          throw new InvalidCommand({ message: "Expected device arguments" });
        }
        const name = boundCommand(argv, pinned);
        if (android && busy) {
          return json({ error: { code: "device_busy", retryable: true, sessionEnded: false } });
        }
        if (android) {
          busy = true;
          done = Promise.withResolvers<void>();
          backend?.pending?.add(done.promise);
        }
        if (backend?.validate) {
          await backend.validate();
          if (!server.listening || backend.signal.aborted) return json({ error: disconnected });
        }
        if (android && entryPath && (name === "open" || name === "install")) {
          const args = argv.at(-1) === "--json" ? argv.slice(0, -1) : argv;
          const target = args[1];
          if (
            name === "open" &&
            args.includes("--relaunch") &&
            !args.includes("--help") &&
            !args.includes("-h")
          ) {
            // boundCommand already checked every option. Preserve launch hints
            // such as --metro-port, but never put the pinned flags after `--`.
            if (args[0] !== "open" || !target || args.includes("--"))
              throw new InvalidCommand({ message: "Expected open <package> --relaunch" });
            const result = await android.relaunch(target, async (timeout) => {
              const receipt = await runAndroidCli(
                android,
                node,
                entryPath,
                targetArgs,
                args,
                timeout,
              );
              if (!isOpen(receipt)) throw new Error("Missing Android open receipt");
            });
            await backend?.validate?.();
            return json({ result });
          }
          if (name === "install" && args.length === 2 && args[0] === "install") {
            if (!target || target.startsWith("-") || !target.endsWith(".apk"))
              throw new InvalidCommand({ message: "Expected install <apk>" });
            const receipt = await runAndroidCli(
              android,
              node,
              entryPath,
              targetArgs,
              args,
              115_000,
            );
            if (!isInstall(receipt)) throw new Error("Missing Android install receipt");
            await backend?.validate?.();
            android.installed(receipt.data.appId);
            return json({ result: { ...receipt.data, installed: true } });
          }
        }
        if (name === "help" && argv[1] === "mobile" && !backend?.execute) {
          return json({
            output: { code: 0, stdout: deviceSelectionInstructions + "\n", stderr: "" },
          });
        }
        if (name === "mobile" && !backend?.execute) {
          return json({ result: await mobileCommand(backend, marker, argv) });
        }
        const screenshot =
          name === "screenshot" && !argv.includes("--help") && !argv.includes("-h");
        if (screenshot && backend?.screenshot) {
          png = await backend.screenshot();
        } else if (backend?.execute) {
          if (screenshot)
            throw new InvalidCommand({ message: "Adapter does not support screenshots" });
          const output = await backend.execute(argv);
          if (name === "close" && output.code === 0 && backend.invalidate) {
            // The caller can disappear while close drains the console. A live
            // response must flush first, but a destroyed one never emits finish.
            if (res.destroyed) backend.invalidate();
            else res.once("close", backend.invalidate);
          }
          return json({ output });
        } else {
          if (android) {
            // The launcher owns the interactive child's stdio. Keep the claim
            // until it acknowledges exit, not merely until we send cancellation.
            if (res.destroyed) return;
            const exit = Promise.withResolvers<void>();
            const path = `/exited/${SecureRandom.uuidV4Unsafe()}`;
            stock = { path, response: res, exited: exit.resolve };
            const lost = () => {
              backend?.unconfirmedExit?.();
              backend?.invalidate?.();
              exit.resolve();
            };
            res.once("close", lost);
            res.setHeader("x-device-stock", path);
            res.flushHeaders();
            await exit.promise;
            res.off("close", lost);
            stock = undefined;
            res.end();
            if (bindings.get(dir) !== stop) server.close();
            return;
          }
          if (backend) {
            // Hold the response open until the stock CLI exits. An abort closes
            // this connection even if the command has already passed validation.
            res.setHeader("x-device-stock", "1");
            res.flushHeaders();
            return;
          }
          return json({ stock: true });
        }
      }
      const { png: normalized, ...dimensions } = await normalizeScreenshotPng(png);
      // The stock CLI uploads its capture in a separate request. Recheck the
      // generation after capture and normalization, before returning any pixels.
      if (backend?.validate) await backend.validate();
      if (!server.listening || backend?.signal.aborted) return json({ error: disconnected });
      res.setHeader("x-dimensions", JSON.stringify(dimensions));
      res.end(normalized);
    } catch (cause) {
      const error = isToolFailure(cause)
        ? (cause.mobile ?? { code: "unsupported_capability", sessionEnded: false })
        : cause;
      if (error && typeof error === "object" && "code" in error && "sessionEnded" in error) {
        if (error.sessionEnded === true) {
          json({ error: disconnected });
          backend?.invalidate?.();
          stop();
        } else {
          const { code } = error;
          json({
            error: {
              code,
              sessionEnded: false,
              retryable: "retryable" in error && error.retryable === true,
              ...("capability" in error && { capability: error.capability }),
            },
          });
        }
        return;
      }
      // Transport failures can contain a complete run-as command; never echo them.
      const message = isInvalidCommand(error) ? error.message : undefined;
      json({
        error: {
          code: message ? "invalid_request" : "unavailable",
          retryable: false,
          sessionEnded: false,
          message,
        },
      });
    } finally {
      if (done) {
        busy = false;
        backend?.pending?.delete(done.promise);
        done.resolve();
      }
    }
  });
  const stop = () => {
    if (bindings.get(dir) !== stop) return;
    bindings.delete(dir);
    backend?.signal.removeEventListener("abort", stop);
    if (stock) {
      const { response } = stock;
      response.write("cancel");
      response.setTimeout(5_000, () => response.destroy());
      return;
    }
    server.close();
    server.closeAllConnections();
  };
  server.once("close", () => Effect.runFork(cleanup));
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(socket, listening.resolve);
  await listening.promise;
  server.off("error", listening.reject);
  server.unref();
  bindings.get(dir)?.();
  bindings.set(dir, stop);
  if (backend?.signal.aborted) stop();
  else backend?.signal.addEventListener("abort", stop, { once: true });
  return { socket, stop };
}

/** agent-device 0.21.41's flags that take a value, so the launcher can find the command past them. */
const VALUE_FLAGS: ReadonlyArray<string> = [
  "--activity",
  "--all",
  "--android-device-allowlist",
  "--app",
  "--appium-version",
  "--artifact",
  "--artifacts-dir",
  "--aws-app-arn",
  "--aws-device-arn",
  "--aws-interaction-mode",
  "--aws-project-arn",
  "--aws-region",
  "-b",
  "--baseline",
  "--bearer-token",
  "--bundle-url",
  "--button",
  "--config",
  "--count",
  "--crop-on",
  "--custom-network",
  "-d",
  "--daemon-auth-token",
  "--daemon-base-url",
  "--daemon-server-mode",
  "--daemon-transport",
  "--delay-ms",
  "--depth",
  "--device",
  "--device-baseline",
  "--device-mode",
  "--device-orientation",
  "--dsym",
  "--duration-ms",
  "-e",
  "--env",
  "--fps",
  "--from",
  "--geo-location",
  "--github-actions-artifact",
  "--header",
  "--hold-ms",
  "--host",
  "--image-tag",
  "--in-app",
  "--include",
  "--interval-ms",
  "--ios-simulator-device-set",
  "--ios-xctest-derived-data-path",
  "--ios-xctest-env-dir",
  "--ios-xctestrun-file",
  "--jitter-px",
  "--keyframes",
  "--kind",
  "--language",
  "--launch-args",
  "--launch-console",
  "--launch-url",
  "--lease-backend",
  "--lease-id",
  "--level",
  "--listen-host",
  "--locale",
  "--max-passes",
  "--max-steps",
  "--metro-host",
  "--metro-kind",
  "--metro-port",
  "--network-profile",
  "--on-error",
  "--os",
  "--os-version",
  "--out",
  "--pattern",
  "--pause-ms",
  "--pick",
  "--pixel-density",
  "--pixels",
  "--plan-digest",
  "--platform",
  "--pointer-count",
  "--port",
  "--probe-timeout-ms",
  "--project-root",
  "--provider",
  "--provider-app",
  "--provider-appium-version",
  "--provider-build",
  "--provider-custom-network",
  "--provider-device-orientation",
  "--provider-device-type",
  "--provider-geo-location",
  "--provider-language",
  "--provider-locale",
  "--provider-network-hosts",
  "--provider-network-profile",
  "--provider-os-version",
  "--provider-project",
  "--provider-session",
  "--provider-session-name",
  "--provider-timezone",
  "--proxy-base-url",
  "--public-base-url",
  "--public-origin",
  "--quality",
  "--record-as",
  "--remote-config",
  "--reporter",
  "--report-junit",
  "--retention-ms",
  "--retries",
  "--run-id",
  "--runtime-file",
  "-s",
  "--scale",
  "--scope",
  "--search-path",
  "--serial",
  "--session",
  "--session-isolation",
  "--session-lock",
  "--settle-quiet",
  "--shard-all",
  "--shard-split",
  "--startup-timeout-ms",
  "--state-dir",
  "--status-host",
  "--steps",
  "--steps-file",
  "--surface",
  "--system",
  "--target",
  "--target-app",
  "--template",
  "--tenant",
  "--threshold",
  "--timeout",
  "--timezone",
  "--udid",
  "--until",
  "--wait",
];

function boundCommand(argv: readonly string[], pinned: ReadonlySet<string>) {
  for (const arg of argv) {
    if (!arg.startsWith("-")) continue;
    const option = arg.split("=", 1)[0]!;
    const key = option.toLowerCase().replaceAll(/[-_]/g, "").replace(/^no/, "");
    if (
      pinned.has(option) ||
      /^-[^-]*[sdup]/i.test(option) ||
      option.startsWith("-H") ||
      /^(?:host|phone|device(?!(?:orientation|baseline)$)|udid|serial|target(?!app$)|session|platform|daemon|config|remote|provider|lease|tenant|transport|simulator|emulator)/.test(
        key,
      ) ||
      /^(?:android|ios|awsdevice|runtimefile|statedir|proxybaseurl|publicbaseurl|endpoint|connection|server|avd|model|pick$|os$|osversion|port$|physical|tablet|ipad|iphone)/.test(
        key,
      )
    ) {
      throw new InvalidCommand({ message: "Cannot override a bound device target or session" });
    }
  }
  let index = 0;
  for (; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") {
      index++;
      break;
    }
    if (!arg.startsWith("-")) break;
    if (VALUE_FLAGS.includes(arg) && ++index === argv.length)
      throw new InvalidCommand({ message: "Missing option value" });
  }
  const name = argv[index];
  if (name === "mobile" && index !== 0)
    throw new InvalidCommand({ message: "Start the command with mobile" });
  if (
    ["connect", "disconnect", "daemon", "auth", "device", "cdp"].includes(name ?? "") &&
    !argv.includes("--help") &&
    !argv.includes("-h")
  ) {
    throw new InvalidCommand({ message: "T3 Code manages this device connection" });
  }
  return name;
}

// Help gets no bound flags (agent-device reads --config even for help); only args before `--` are flags.
// agent-device 0.21.31 refuses some bound flags per command; connect/disconnect/auth/daemon would
// replace T3's connection; device status reads this machine's claims. It reports a sandboxed shell and a
// dropped tunnel alike, so check first, at --daemon-base-url if given, as agent-device prefers it.
const launcherSource = (
  node: string,
  entryPath: string | undefined,
  boundArgs: ReadonlyArray<string>,
  socket?: string,
) =>
  `import { spawn } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect } from "node:net";
const entry = ${JSON.stringify(entryPath)};
const bound = ${JSON.stringify(boundArgs)};
const socketPath = ${JSON.stringify(socket)};
const disconnected = ${JSON.stringify(disconnected)};
const session = new AbortController();
let watch;
const rpc = async (path, body) => {
  const { promise, resolve, reject } = Promise.withResolvers();
  const call = request({ socketPath, path, method: "POST", agent: false }, res => {
    if (res.headers["x-device-stock"]) {
      watch = res;
      res.on("data", () => session.abort());
      res.on("error", () => session.abort());
      res.on("close", () => session.abort());
      resolve({ stock: true });
      return;
    }
    const chunks = [];
    res.on("data", chunk => chunks.push(chunk));
    res.on("error", reject);
    res.on("end", () => {
      const data = Buffer.concat(chunks);
      const meta = res.headers["x-dimensions"];
      resolve(meta ? { png: data, dimensions: JSON.parse(meta) } : JSON.parse(data));
    });
  });
  call.on("error", reject);
  call.end(body);
  const reply = await promise.catch(() => ({ error: disconnected }));
  if (reply.error) {
    console.error(JSON.stringify(reply.error));
    process.exitCode = 1;
    return;
  }
  return reply;
};
const refused = new Map([["cdp", ["--platform", "--udid", "--config", "--session"]], ["connection", ["--platform", "--udid"]]]);
const managed = ["connect", "disconnect", "auth", "daemon"];
const args = process.argv.slice(2);
const end = args.indexOf("--");
const options = end < 0 ? args.slice() : args.slice(0, end);
const valued = new Set(${JSON.stringify(VALUE_FLAGS)});
let commandIndex = 0;
for (; commandIndex < args.length; commandIndex++) {
  const arg = args[commandIndex];
  if (arg === "--") { commandIndex++; break; }
  if (!arg.startsWith("-")) break;
  if (!arg.includes("=") && valued.has(arg)) commandIndex++;
}
const name = args[commandIndex] ?? "";
const informational = args.length === 0 || ["help", "--help", "-h", "--version", "version"].includes(args[0]) || options.includes("--help") || options.includes("-h");
if (socketPath && args[0] === "install" && args[1] && !args[1].startsWith("-") &&
    (args.length === 2 || (args.length === 3 && args[2] === "--json"))) {
  args[1] = resolve(args[1]);
}
const reply = socketPath ? await rpc("/", JSON.stringify(args)) : { stock: true };
if (!reply) process.exit(1);
if (reply.result) {
  console.log(JSON.stringify(reply.result));
} else if (reply.output) {
  process.stdout.write(reply.output.stdout);
  process.stderr.write(reply.output.stderr);
  process.exitCode = reply.output.code;
} else {
  try {
    await runStock();
  } finally {
    const ack = watch?.headers["x-device-stock"];
    if (ack && ack !== "1") await rpc(ack, "");
    watch?.destroy();
  }
}
async function runStock() {
if (!informational && managed.includes(name)) {
  console.error("T3 Code manages this command's connection to the device, so \`" + name + "\` is not available through it.");
  process.exitCode = 1;
  return;
}
if (!informational && name === "device") {
  console.error("\`device status\` reads this machine's device claims, not those on the device's host, so it is not available through this command. Quote the DEVICE_IN_USE error instead.");
  process.exitCode = 1;
  return;
}
const skip = refused.get(name) ?? [];
if (!informational) for (let index = 0; index + 1 < bound.length; index += 2) if (!skip.includes(bound[index])) options.push(bound[index], bound[index + 1]);
const command = end < 0 ? options : [...options, ...args.slice(end)];
const hasValue = flag => { const index = options.indexOf(flag); return options.some(arg => arg.startsWith(flag + "=") && arg.length > flag.length + 1) || (index >= 0 && !!options[index + 1] && !options[index + 1].startsWith("--")); };
if (!reply.png && !informational && !skip.includes("--session") && !(hasValue("--config") && hasValue("--session"))) {
  console.error("Call device_open first and run the agent-device command it returns. " + ${JSON.stringify(deviceSelectionInstructions)});
  process.exitCode = 1;
  return;
}
if (!reply.png && !existsSync(entry)) {
  console.error(${JSON.stringify(STALE_RUNTIME)});
  process.exitCode = 1;
  return;
}
const valueOf = flag => { const inline = options.find(arg => arg.startsWith(flag + "=")); if (inline) return inline.slice(flag.length + 1); const index = options.indexOf(flag); return index >= 0 ? options[index + 1] : undefined; };
const endpoint = () => { try { const url = new URL(valueOf("--daemon-base-url") ?? JSON.parse(readFileSync(valueOf("--config"), "utf8")).daemonBaseUrl); return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port ? url : undefined; } catch { return undefined; } };
const local = reply.png || informational || refused.has(name) ? undefined : endpoint();
if (local) {
  const failure = await new Promise(resolve => {
    const socket = connect({ host: local.hostname.replace(/^\\[|\\]$/g, ""), port: Number(local.port) });
    socket.setTimeout(3000, () => { socket.destroy(); resolve("ETIMEDOUT"); });
    socket.once("connect", () => { socket.destroy(); resolve(undefined); });
    socket.once("error", error => resolve(error.code ?? "ERROR"));
  });
  if (failure === "EPERM" || failure === "EACCES") {
    console.error("This shell cannot reach T3 Code's device connection at " + local.host + " (connect " + failure + "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.");
    process.exitCode = 1;
    return;
  }
  if (failure) {
    console.error("T3 Code's device connection at " + local.host + " is not reachable from this shell (connect " + failure + "). Call device_open again to reconnect; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.");
    process.exitCode = 1;
    return;
  }
}
const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
for (const key of Object.keys(env)) if (/^AGENT_DEVICE_/i.test(key)) delete env[key];
const run = async (argv, stdio) => {
  if (session.signal.aborted) {
    console.error(JSON.stringify(disconnected));
    return 1;
  }
  const child = spawn(${JSON.stringify(node)}, [entry, ...argv], { stdio, env });
  const { promise, resolve } = Promise.withResolvers();
  const abort = () => child.kill("SIGKILL");
  session.signal.addEventListener("abort", abort, { once: true });
  child.once("error", error => console.error(error.message));
  child.once("close", code => resolve(code ?? 1));
  const code = await promise;
  session.signal.removeEventListener("abort", abort);
  if (!session.signal.aborted) return code;
  console.error(JSON.stringify(disconnected));
  return 1;
};
if (socketPath && name === "screenshot" && !informational) {
  let path;
  const flags = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (index === commandIndex || arg === "--" || arg === "--json") continue;
    if (arg === "--annotate" || (reply.stock && arg === "--overlay-refs")) {
      flags.push(arg);
      continue;
    }
    if (reply.stock && (arg === "--pixel-density" || arg.startsWith("--pixel-density="))) {
      const density = arg === "--pixel-density" ? args[++index] : arg.slice("--pixel-density=".length);
      const value = Number(density);
      if (!Number.isFinite(value) || value <= 0) {
        console.error("Expected a positive --pixel-density value");
        process.exitCode = 1;
        return;
      }
      flags.push("--pixel-density", density);
      continue;
    }
    const output = arg === "--out" ? args[++index] : arg.startsWith("--out=") ? arg.slice(6) : arg;
    if (!output || output.startsWith("-") || path) {
      console.error("Expected screenshot [path | --out path] [--json]");
      process.exitCode = 1;
      return;
    }
    path = output;
  }
  const destination = resolve(path ?? "screenshot-" + Date.now() + ".png");
  let image = reply;
  if (reply.stock) {
    const dir = mkdtempSync(join(tmpdir(), "t3-capture-"));
    try {
      const raw = join(dir, "raw.png");
      process.exitCode = await run(["screenshot", raw, ...flags, ...bound], ["inherit", "ignore", "inherit"]);
      if (process.exitCode === 0) {
        if (statSync(raw).size > 32 * 1024 * 1024) throw new Error("Screenshot exceeds 32 MiB");
        image = await rpc("/png", readFileSync(raw));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (image?.png) {
    writeFileSync(destination, image.png);
    console.log(JSON.stringify({ path: destination, ...image.dimensions }));
  }
} else {
  process.exitCode = await run(command, "inherit");
}
}
`;

/** Writes a launcher into `dir` and returns the executable agents run. */
const writeLauncher = Effect.fn("AgentDeviceShim.writeLauncher")(function* (input: {
  readonly node: string;
  readonly dir: string;
  readonly entryPath: string | undefined;
  readonly boundArgs: ReadonlyArray<string>;
  readonly socket?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { node } = input;
  yield* fs.makeDirectory(input.dir, { recursive: true });
  const launcherPath = path.join(input.dir, "agent-device-launcher.mjs");
  yield* fs.writeFileString(
    launcherPath,
    launcherSource(node, input.entryPath, input.boundArgs, input.socket),
  );
  if (platform === "win32") {
    const script = `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nif not exist "${node}" (echo ${STALE_RUNTIME} 1>&2 & exit /b 1)\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${node}" "${launcherPath}" %*\r\n`;
    const scriptPath = path.join(input.dir, "agent-device.cmd");
    yield* fs.writeFileString(scriptPath, script);
    return scriptPath;
  }
  const script = `#!/bin/sh\n[ -x ${quoteShell(node)} ] || { echo ${quoteShell(STALE_RUNTIME)} >&2; exit 1; }\nexport ELECTRON_RUN_AS_NODE=1\nexec ${quoteShell(node)} ${quoteShell(launcherPath)} "$@"\n`;
  const scriptPath = path.join(input.dir, "agent-device");
  yield* fs.writeFileString(scriptPath, script);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

/** The unbound launcher: every call needs the device's target flags. */
export const ensureAgentDeviceShim = Effect.fn("AgentDeviceShim.ensure")(function* (input: {
  readonly entryPath: string;
  readonly stateDir: string;
}) {
  const path = yield* Path.Path;
  const shimDir = path.join(input.stateDir, SHIM_DIR);
  const node = yield* resolveNodeExecutable("Device automation");
  yield* writeLauncher({ node, dir: shimDir, entryPath: input.entryPath, boundArgs: [] });
  return shimDir;
});

/**
 * A launcher for one agent-device session with its target flags built in, so
 * agents pass none, and a shell that does not word-split a variable cannot mangle them.
 */
export const bindAgentDeviceLauncher = Effect.fn("AgentDeviceShim.bind")(function* (input: {
  readonly entryPath: string | undefined;
  readonly stateDir: string;
  readonly session: string;
  readonly targetArgs: ReadonlyArray<string>;
  readonly backend?: SessionCommandBackend;
}) {
  const path = yield* Path.Path;
  const node = yield* resolveNodeExecutable("Device automation");
  const dir = path.join(input.stateDir, TARGETS_DIR, input.session);
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const root =
    platform === "win32" ? undefined : yield* fs.makeTempDirectory({ prefix: "t3-device-" });
  const socket = root
    ? path.join(root, "rpc")
    : `\\\\.\\pipe\\t3-device-${SecureRandom.uuidV4Unsafe()}`;
  const cleanup = root ? fs.remove(root, { force: true }).pipe(Effect.ignore) : Effect.void;
  const session = yield* Effect.tryPromise({
    try: () =>
      bindSession(socket, cleanup, dir, input.targetArgs, node, input.entryPath, input.backend),
    catch: (cause) =>
      PlatformError.systemError({
        module: "Socket",
        method: "listen",
        _tag: "Unknown",
        pathOrDescriptor: socket,
        cause,
      }),
  }).pipe(
    Effect.onError(() => cleanup),
    Effect.uninterruptible,
  );
  return yield* writeLauncher({
    node,
    dir,
    entryPath: input.entryPath,
    boundArgs: input.targetArgs,
    socket: session.socket,
  }).pipe(Effect.onError(() => Effect.sync(session.stop)));
});

/** Removes the bound launchers of agent-device sessions not in `live`. */
export const pruneAgentDeviceLaunchers = Effect.fn("AgentDeviceShim.prune")(function* (input: {
  readonly stateDir: string;
  readonly live: ReadonlySet<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(input.stateDir, TARGETS_DIR);
  const sessions = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  yield* Effect.forEach(
    sessions.filter((session) => !input.live.has(session)),
    (session) => {
      const target = path.join(dir, session);
      bindings.get(target)?.();
      return fs.remove(target, { recursive: true, force: true });
    },
    { discard: true },
  ).pipe(Effect.ignore);
});

export type AgentDeviceCloseOutcome = "closed" | "no-session" | "failed" | "timed-out";

/** What a launcher's `close` did; only a failure or timeout can leave the device claimed. */
export const agentDeviceCloseOutcome = (result: {
  readonly code: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;
}): AgentDeviceCloseOutcome =>
  result.timedOut
    ? "timed-out"
    : result.code === 0
      ? "closed"
      : result.stderr.includes("SESSION_NOT_FOUND")
        ? "no-session"
        : "failed";
