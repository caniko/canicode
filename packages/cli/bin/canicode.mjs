#!/usr/bin/env node
/* oxlint-disable t3code/no-global-process-runtime -- Standalone zero-dependency CLI launcher runs outside Effect runtime. */
// Bootstrap without dependencies: the pinned runtime already contains Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { resolveChannelIdentity } from "#channel-identity";
import { ensureProductHome, readProductRuntimeMarker } from "#product-home";
import {
  PRODUCT_ID,
  PRODUCT_RELEASE_BASE_URL,
  PRODUCT_RUNTIME_MARKER,
  isProductRuntimeComplete,
  stripUpstreamEnvironment,
} from "#product-identity";

const { version, optionalDependencies } = JSON.parse(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../package.json"), "utf8"),
);
const require = NodeModule.createRequire(import.meta.url);

const nativePrefix = "@canicode/native-";
const supported = Object.keys(optionalDependencies).map((name) => name.slice(nativePrefix.length));
const executable = process.platform === "win32" ? "canicode.exe" : "canicode";
// Well inside launchd's 20 s ExitTimeOut, which SIGKILLs only the launcher and orphans the runtime.
const TERMINATE_GRACE_MS = 5_000;

function resolveProductHomePath() {
  const raw = process.env.CANICODE_HOME?.trim();
  const home = NodeOS.homedir();
  return !raw
    ? NodePath.join(home, resolveChannelIdentity(version).homeDirectory)
    : raw === "~"
      ? home
      : raw.startsWith("~/") || raw.startsWith("~\\")
        ? NodePath.join(home, raw.slice(2))
        : NodePath.resolve(raw);
}

function productHome() {
  return ensureProductHome(resolveProductHomePath(), {
    claim: true,
    homeDirectory: NodeOS.homedir(),
  });
}

const isTransient = (status) => status === 408 || status === 429 || status >= 500;

async function get(url) {
  let response;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetch(url);
      if (attempt === 4 || !isTransient(response.status)) break;
      await response.body?.cancel();
    } catch (error) {
      if (attempt === 4) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
  }
  if (response.status === 404) {
    throw new Error(
      `${url} does not exist yet. If ${version} was just released, try again in a few minutes.`,
    );
  }
  if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status}`);
  return response;
}

async function download(url, file) {
  const response = await get(url);
  const total = Number(response.headers.get("content-length")) || 0;
  const hash = NodeCrypto.createHash("sha256");
  const out = NodeFS.openSync(file, "w");
  const tty = process.stderr.isTTY;
  let received = 0;
  let shown = -1;
  try {
    for await (const chunk of response.body) {
      hash.update(chunk);
      NodeFS.writeSync(out, chunk);
      received += chunk.byteLength;
      // Redraw once per percent (or per MB without a length), not per chunk.
      const step = total ? Math.floor((received * 100) / total) : Math.floor(received / 1048576);
      if (tty && step !== shown) {
        shown = step;
        const percent = total ? ` ${step}%` : "";
        process.stderr.write(
          `\r\x1b[2Kcanicode: downloading Canicode ${version}${percent} (${(received / 1048576).toFixed(1)} MB)`,
        );
      }
    }
  } finally {
    NodeFS.closeSync(out);
    if (tty) process.stderr.write("\r\x1b[2K");
  }
  return hash.digest("hex");
}

async function install(dir, key) {
  const archive = `canicode-${version}-${key}.${process.platform === "win32" ? "zip" : "tar.gz"}`;
  const base = (process.env.CANICODE_RELEASE_BASE_URL || PRODUCT_RELEASE_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const sums = await (await get(`${base}/v${version}/SHA256SUMS`)).text();
  const expected = /^([0-9a-f]{64})\s+\*?(.+)$/im;
  const line = sums
    .split(/\r?\n/)
    .map((l) => expected.exec(l.trim()))
    .find((m) => m && m[2] === archive);
  if (!line) throw new Error(`${archive} is not listed in the release's SHA256SUMS`);

  // Stage beside the destination and rename atomically to avoid half-installed versions.
  NodeFS.mkdirSync(NodePath.dirname(dir), { recursive: true });
  const staging = NodeFS.mkdtempSync(`${dir}.staging-`);
  try {
    const file = NodePath.join(staging, archive);
    if ((await download(`${base}/v${version}/${archive}`, file)) !== line[1].toLowerCase()) {
      throw new Error(`checksum mismatch for ${archive}`);
    }
    // Windows' own tar.exe reads zip; a Git-for-Windows tar on PATH cannot.
    const tar =
      process.platform === "win32" ? `${process.env.SystemRoot}\\System32\\tar.exe` : "tar";
    const extract = NodeChildProcess.spawnSync(
      tar,
      ["-xf", file, "-C", staging, "--strip-components=1"],
      {
        stdio: "inherit",
      },
    );
    if (extract.status !== 0) throw new Error(`could not extract ${archive}`);
    NodeFS.rmSync(file);
    const validate = NodeChildProcess.spawnSync(NodePath.join(staging, executable), ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const reportedVersion = validate.stdout.trim().split(/\s+/).at(-1)?.replace(/^v/, "");
    if (validate.status !== 0 || reportedVersion !== version) {
      throw executableError(
        key,
        validate.error?.message ||
          validate.stderr?.trim() ||
          (validate.status === 0
            ? `archive reported version ${validate.stdout.trim()}`
            : `--version exited with ${validate.signal || validate.status}`),
      );
    }
    NodeFS.writeFileSync(NodePath.join(staging, ".install-complete"), `${version}\n`);
    NodeFS.writeFileSync(NodePath.join(staging, PRODUCT_RUNTIME_MARKER), `${PRODUCT_ID}\n`);
    publish(staging, dir);
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

const isComplete = (dir) => {
  const product = readProductRuntimeMarker(dir, PRODUCT_RUNTIME_MARKER);
  const installed = readProductRuntimeMarker(dir, ".install-complete");
  return (
    product !== undefined &&
    installed !== undefined &&
    isProductRuntimeComplete(installed, version, product) &&
    NodeFS.lstatSync(NodePath.join(dir, executable), { throwIfNoEntry: false })?.isFile() === true
  );
};

/** Preserve concurrently published complete installs; replace only owned incomplete folders. */
function publish(staging, dir) {
  try {
    NodeFS.renameSync(staging, dir);
    return;
  } catch (error) {
    if (isComplete(dir)) return;
    if (!NodeFS.existsSync(dir)) throw error;
  }
  const lock = `${dir}.lock`;
  try {
    NodeFS.mkdirSync(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      `another canicode is installing ${version}. If none is running, delete ${lock} and try again.`,
      { cause: error },
    );
  }
  const stale = `${staging}.stale`;
  try {
    // A peer may have published between our marker check and taking the lock.
    if (isComplete(dir)) return;
    if (readProductRuntimeMarker(dir, PRODUCT_RUNTIME_MARKER)?.trim() !== PRODUCT_ID) {
      throw new Error(`Refusing to replace unowned runtime at ${dir}.`);
    }
    // Move it aside rather than deleting in place: once the folder is empty, a
    // peer's first rename can land in it.
    NodeFS.renameSync(dir, stale);
    try {
      NodeFS.renameSync(staging, dir);
    } catch (error) {
      if (!isComplete(dir)) throw error;
    }
  } finally {
    NodeFS.rmSync(lock, { recursive: true, force: true });
    NodeFS.rmSync(stale, { recursive: true, force: true });
  }
}

function resolveNativeExecutable(key) {
  try {
    return require.resolve(`${nativePrefix}${key}/bin/${executable}`);
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND" && error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED")
      throw error;
    return undefined;
  }
}

function bootstrapCacheDir() {
  const xdg = process.env.XDG_CACHE_HOME?.trim();
  const base = xdg ? NodePath.resolve(xdg) : NodePath.join(NodeOS.homedir(), ".cache");
  return NodePath.join(base, "canicode-bootstrap", "runtime", "versions", version);
}

const rootValueFlags = new Set([
  "--mode",
  "--port",
  "--host",
  "--base-dir",
  "--dev-url",
  "--bootstrap-fd",
  "--tailscale-serve-port",
  "--wg-cidr",
  "--log-level",
  "--completions",
]);

function isMigrateHomeInvocation(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") return false;
    if (token === "--wg") {
      // Match cliArgs.ts normalizeOptionalFlagValue: any non-flag next token is --wg's value.
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (rootValueFlags.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return token === "migrate-home";
  }
  return false;
}

async function resolveServerInvocation(key) {
  const nativeExecutable = resolveNativeExecutable(key);
  if (nativeExecutable) return { command: nativeExecutable, args: [] };
  const workspace = NodePath.resolve(import.meta.dirname, "../../../apps/server/dist/bin.mjs");
  if (
    NodeFS.existsSync(workspace) &&
    NodeFS.existsSync(NodePath.resolve(import.meta.dirname, "../../../pnpm-workspace.yaml"))
  ) {
    return { command: process.execPath, args: [workspace] };
  }
  if (isMigrateHomeInvocation(process.argv.slice(2))) {
    // Validate ownership and ancestor safety without claiming before reusing an installed runtime.
    let normalDir;
    try {
      const safeHome = ensureProductHome(resolveProductHomePath(), {
        claim: false,
        homeDirectory: NodeOS.homedir(),
      });
      normalDir = NodePath.join(safeHome, "runtime", "versions", version);
    } catch {
      normalDir = undefined;
    }
    if (normalDir && isComplete(normalDir)) {
      return { command: NodePath.join(normalDir, executable), args: [] };
    }
    const dir = bootstrapCacheDir();
    if (!isComplete(dir)) await install(dir, key);
    return { command: NodePath.join(dir, executable), args: [] };
  }
  const dir = NodePath.join(productHome(), "runtime", "versions", version);
  if (!isComplete(dir)) await install(dir, key);
  return { command: NodePath.join(dir, executable), args: [] };
}
async function main() {
  const key = `${process.platform}-${process.arch}`;
  if (!supported.includes(key)) {
    throw new Error(
      `No Canicode CLI build is available for ${key} (supported: ${supported.join(", ")}).`,
    );
  }
  stripUpstreamEnvironment(process.env);
  const { command, args } = await resolveServerInvocation(key);

  // Service IPC and signals must reach the child; terminal Ctrl-C already does, so do not forward SIGINT twice.
  const ipc = process.send !== undefined;
  const child = NodeChildProcess.spawn(command, [...args, ...process.argv.slice(2)], {
    stdio: ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
    env: { ...process.env, CANICODE_NPM_LAUNCHER_PATH: import.meta.filename },
  });
  if (ipc) {
    process.on("message", (message) => child.connected && child.send(message));
    child.on("message", (message) => process.connected && process.send(message));
    process.on("disconnect", () => child.connected && child.disconnect());
  }
  let force;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (!ipc && signal === "SIGINT") return;
      child.kill(signal);
      force ??= setTimeout(() => killTree(child), TERMINATE_GRACE_MS).unref();
    });
  }
  child.on("error", (error) => fail(executableError(key, error.message)));
  child.on("exit", (code, signal) =>
    process.exit(code ?? 128 + (NodeOS.constants.signals[signal] || 1)),
  );
}

/** SIGKILL the runtime and its providers, which a runtime stuck on shutdown never stops. */
function killTree(child) {
  const pids = [child.pid];
  if (process.platform !== "win32") {
    const table =
      NodeChildProcess.spawnSync("ps", ["-A", "-o", "pid=,ppid="], {
        encoding: "utf8",
        timeout: 2_000,
      }).stdout || "";
    const rows = table
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    for (let i = 0; i < pids.length; i++) {
      for (const [pid, ppid] of rows) if (ppid === pids[i]) pids.push(pid);
    }
  }
  for (const pid of pids.slice(1)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  child.kill("SIGKILL");
}

function executableError(key, detail) {
  return new Error(
    `could not run Canicode ${version} for ${key}: ${detail}` +
      (process.platform === "linux"
        ? "\nThe Linux release requires glibc; musl-based systems such as Alpine are not supported. Use a glibc-based Linux environment."
        : ""),
  );
}

function fail(error) {
  process.stderr.write(`canicode: ${error.message}\n`);
  process.exitCode = 1;
}

await main().catch(fail);
