// @effect-diagnostics nodeBuiltinImport:off -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import {
  type AgentControlGroups,
  AgentScope,
  type AgentScopeCommand,
  AgentScopeEnvHandoffError,
  agentScopeCommand,
  agentScopeEnvHandoffArgs,
  type AgentScopePreparedSpawn,
  type AgentScopeShape,
  type AgentSystemdScope,
  cgroupAllowsSwap,
  CGROUP_ROOT,
  readCgroupMemoryLimits,
  buildPosixEnvHandoffScript,
  buildPosixEnvOverlay,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { composeWorkspaceConsumerEnv } from "@t3tools/provider-core/server/workspaceEnvironment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

const isAgentScopeEnvHandoffError = Schema.is(AgentScopeEnvHandoffError);
const AGENT_SLICE = "app-t3code-agents.slice";
// Owns every agent slice and competes with the server's unit or scope under app.slice.
const AGENTS_PARENT_SLICE = "app-t3code.slice";
// Low weights yield CPU and disk to the server under contention, where the user manager
// has those controllers: current systemd delegates cpu, rarely io. TasksMax keeps agents
// below logind's 33% per-user task limit, leaving forks for the server.
const AGENTS_PARENT_PROPERTIES = ["CPUWeight=10", "IOWeight=10", "TasksMax=25%"];

export function ownedAgentSlice(stateDir: string): string {
  const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return `app-t3code-agents-${hash}.slice`;
}

const GiB = 1024 ** 3;

/**
 * Agents leave about 6 GB free before throttling and 4 GB before an OOM kill (at
 * least half and three quarters of RAM go to agents) so the server and sshd keep
 * working. Without swap, MemoryHigh stalls every agent and never reaches the kill.
 */
function agentSliceMemoryLimits(totalBytes: number, hasSwap: boolean) {
  return {
    high: hasSwap
      ? Math.max(totalBytes - 6 * GiB, Math.floor(totalBytes / 2))
      : ("infinity" as const),
    max: Math.max(totalBytes - 4 * GiB, Math.floor(totalBytes * 0.75)),
  };
}

function scopeMemoryOptions(cap: number, hasSwap: boolean, env: NodeJS.ProcessEnv) {
  const maxOverride = Number(env.T3CODE_AGENT_SCOPE_MEMORY_MAX_MB) * 1024 ** 2;
  const highOverride = Number(env.T3CODE_AGENT_SCOPE_MEMORY_HIGH_MB) * 1024 ** 2;
  const max = Math.min(
    cap,
    Number.isSafeInteger(maxOverride) && maxOverride > 0
      ? maxOverride
      : Math.min(12 * GiB, Math.max(3 * GiB, Math.floor(cap * 0.65))),
  );
  const hasExplicitHigh = Number.isSafeInteger(highOverride) && highOverride > 0;
  // Without swap, MemoryHigh stalls the scope instead of reaching OOM kill; only apply it when swap exists or explicitly configured.
  const high = hasExplicitHigh
    ? Math.min(max, highOverride)
    : hasSwap
      ? Math.min(max, Math.min(8 * GiB, Math.max(2 * GiB, Math.floor(cap * 0.45))))
      : undefined;
  return [
    ...(high === undefined ? [] : [`--property=MemoryHigh=${high}`]),
    `--property=MemoryMax=${max}`,
  ];
}

export interface ScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly result: string;
  readonly oomPolicy: string;
  readonly oomKills: number | undefined;
  readonly populated: boolean | undefined;
}

/** Pipes can close before systemd records oom-kill; stopping, empty or OOM-counted scopes remain pending. */
function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill") return "oom-killed";
  if (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed"
  ) {
    return "gone";
  }
  if (
    state.activeState === "deactivating" ||
    (state.oomKills ?? 0) > 0 ||
    state.populated === false
  ) {
    return "stopping";
  }
  return "running";
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

function parseCgroupCounter(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
}

// systemd's default 90 s stop timeout would outlast our leftover-agent wait.
// Delegation lets rootless containers (Podman, kind) manage their own cgroups.
const SCOPE_OPTIONS = ["--property=TimeoutStopSec=10s", "--property=Delegate=yes"];
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
const CLEAR_FAILED_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return AgentScope.defaultValue();

  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = composeWorkspaceConsumerEnv({
    kind: "provider",
    baseEnv: yield* HostProcess.Environment,
    isWindows: false,
    delta: {},
  }).env;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const { hasOtherLiveOwner } = yield* ProviderProcesses.ProviderProcesses;
  const ownedSlice = ownedAgentSlice(stateDir);
  const layerScope = yield* Effect.scope;

  const resolve = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  // systemd-run does not search the caller's cwd, so anchor a relative path to it. Keep ".."
  // as spelled: collapsing it would skip a symlinked parent directory.
  const anchor = (resolved: string) =>
    path.isAbsolute(resolved) ? resolved : `${process.cwd()}${path.sep}${resolved}`;

  // Termux and similar hosts have no /bin/sh, only an `sh` on PATH. Launcher
  // scripts put it in a shebang, which needs an absolute path.
  const shell = (yield* fileSystem.exists("/bin/sh").pipe(Effect.orElseSucceed(() => false)))
    ? "/bin/sh"
    : anchor((yield* resolve("sh", hostEnvironment)) ?? "/bin/sh");
  const resolvedRm = yield* resolve("rm", hostEnvironment);
  const rmPath = resolvedRm === null ? undefined : anchor(resolvedRm);
  // R63: Packaged single-executable servers cannot run `-e` (`ProcessLauncher.ts`); omit
  // `nodePath` there so the handoff wrapper truncates immediately instead of invoking `-e`.
  const isExecutable = yield* HostProcess.IsExecutable;
  const executablePath = yield* HostProcess.ExecutablePath;
  const nodePath = !isExecutable && executablePath ? anchor(executablePath) : undefined;
  const stateDirHash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  const ensurePrivateEnvDirAsync = async (candidate: string): Promise<string | undefined> => {
    try {
      await NodeFSP.mkdir(candidate, { mode: 0o700, recursive: true });
      const stats = await NodeFSP.lstat(candidate);
      const uid = process.getuid?.();
      if (
        !stats.isDirectory() ||
        stats.isSymbolicLink() ||
        (uid !== undefined && stats.uid !== uid) ||
        (stats.mode & 0o077) !== 0
      ) {
        return undefined;
      }
      return candidate;
    } catch {
      return undefined;
    }
  };
  const resolveEnvHandoffDirAsync = async (): Promise<string | undefined> => {
    const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR?.trim();
    if (runtimeDir) {
      try {
        const runtimeStats = await NodeFSP.lstat(runtimeDir);
        const uid = process.getuid?.();
        if (
          runtimeStats.isDirectory() &&
          !runtimeStats.isSymbolicLink() &&
          (uid === undefined || runtimeStats.uid === uid)
        ) {
          const runtimeEnvDir = await ensurePrivateEnvDirAsync(
            path.join(runtimeDir, `t3-agent-env-${stateDirHash}`),
          );
          if (runtimeEnvDir !== undefined) return runtimeEnvDir;
        }
      } catch {
        // Fall through when XDG_RUNTIME_DIR is absent or inaccessible.
      }
    }
    const uidTag = process.getuid?.() ?? "u";
    const tmpEnvDir = await ensurePrivateEnvDirAsync(
      path.join(NodeOS.tmpdir(), `t3-agent-env-${uidTag}-${stateDirHash}`),
    );
    if (tmpEnvDir !== undefined) return tmpEnvDir;
    // R65 + R67: Never fall back to unverified `stateDir` or raw world-writable `tmpdir`; only
    // use a private mode-0700 owned subdirectory inside `stateDir`, failing closed otherwise.
    try {
      await NodeFSP.stat(stateDir);
      return await ensurePrivateEnvDirAsync(path.join(stateDir, ".t3-agent-env"));
    } catch {
      return undefined;
    }
  };
  const isSafeEnvSweepDirAsync = async (
    candidate: string,
    requirePrivateMode: boolean,
  ): Promise<boolean> => {
    try {
      const stats = await NodeFSP.lstat(candidate);
      const uid = process.getuid?.();
      return (
        stats.isDirectory() &&
        !stats.isSymbolicLink() &&
        (uid === undefined || stats.uid === uid) &&
        (!requirePrivateMode || (stats.mode & 0o077) === 0)
      );
    } catch {
      return false;
    }
  };
  const sweepStaleEnvHandoffFilesAsync = async (dir: string, requirePrivateMode: boolean) => {
    // R66 + R67: Revalidate symlink, ownership, and mode checks asynchronously before sweeping any
    // handoff directory so startup cleanup neither blocks the event loop nor follows symlinks.
    if (!(await isSafeEnvSweepDirAsync(dir, requirePrivateMode))) return;
    try {
      for (const entry of await NodeFSP.readdir(dir)) {
        if (!entry.startsWith(".t3-agent-env-") || !entry.endsWith(".sh")) continue;
        try {
          await NodeFSP.unlink(path.join(dir, entry));
        } catch {
          // Best-effort cleanup of stale crash leftovers.
        }
      }
    } catch {
      // Directory may not exist yet.
    }
  };
  const ensurePrivateEnvDir = (candidate: string): string | undefined => {
    try {
      NodeFS.mkdirSync(candidate, { mode: 0o700, recursive: true });
      const stats = NodeFS.lstatSync(candidate);
      const uid = process.getuid?.();
      if (
        !stats.isDirectory() ||
        stats.isSymbolicLink() ||
        (uid !== undefined && stats.uid !== uid) ||
        (stats.mode & 0o077) !== 0
      ) {
        return undefined;
      }
      return candidate;
    } catch {
      return undefined;
    }
  };
  const resolveEnvHandoffDir = (): string | undefined => {
    const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR?.trim();
    if (runtimeDir) {
      try {
        const runtimeStats = NodeFS.lstatSync(runtimeDir);
        const uid = process.getuid?.();
        if (
          runtimeStats.isDirectory() &&
          !runtimeStats.isSymbolicLink() &&
          (uid === undefined || runtimeStats.uid === uid)
        ) {
          const runtimeEnvDir = ensurePrivateEnvDir(
            path.join(runtimeDir, `t3-agent-env-${stateDirHash}`),
          );
          if (runtimeEnvDir !== undefined) return runtimeEnvDir;
        }
      } catch {
        // Fall through when XDG_RUNTIME_DIR is absent or inaccessible.
      }
    }
    const uidTag = process.getuid?.() ?? "u";
    const tmpEnvDir = ensurePrivateEnvDir(
      path.join(NodeOS.tmpdir(), `t3-agent-env-${uidTag}-${stateDirHash}`),
    );
    if (tmpEnvDir !== undefined) return tmpEnvDir;
    if (NodeFS.existsSync(stateDir)) {
      return ensurePrivateEnvDir(path.join(stateDir, ".t3-agent-env"));
    }
    return undefined;
  };
  const envHandoffDir = Option.getOrUndefined(
    yield* Effect.promise(() => resolveEnvHandoffDirAsync()).pipe(
      Effect.timeoutOption("2 seconds"),
    ),
  );
  // R62 + R66 + R67: Reclaim any `.t3-agent-env-*.sh` files left behind by a prior SIGKILL'd server
  // asynchronously under a bounded deadline so startup never blocks the event loop.
  if (!hasOtherLiveOwner) {
    yield* Effect.promise(async () => {
      if (envHandoffDir !== undefined) {
        await sweepStaleEnvHandoffFilesAsync(envHandoffDir, true);
      }
      const privateStateEnvDir = path.join(stateDir, ".t3-agent-env");
      if (envHandoffDir !== privateStateEnvDir) {
        await sweepStaleEnvHandoffFilesAsync(privateStateEnvDir, true);
      }
      if (envHandoffDir !== stateDir) {
        await sweepStaleEnvHandoffFilesAsync(stateDir, false);
      }
    }).pipe(Effect.timeoutOption("2 seconds"), Effect.asVoid);
  }

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner
      .run({ command, args, env: hostEnvironment, extendEnv: false, timeout: "5 seconds" })
      .pipe(Effect.option);

  const readFile = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const readCgroupFile = (controlGroup: string, file: string) =>
    readFile(path.join(CGROUP_ROOT, controlGroup, file));
  let sliceControlGroup: string | undefined;
  const findAgentSlice = Effect.fn("agentScope.findAgentSlice")(function* (systemctl: string) {
    if (sliceControlGroup !== undefined) return sliceControlGroup;
    const shown = yield* run(systemctl, ["--user", "show", AGENT_SLICE, "--property=ControlGroup"]);
    const controlGroup =
      shown._tag === "Some" ? parseKeyValues(shown.value.stdout).get("ControlGroup") : undefined;
    if (controlGroup?.startsWith("/")) sliceControlGroup = controlGroup;
    return sliceControlGroup;
  });

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree.
  const stopLeftoverAgents = Effect.fn("agentScope.stopLeftoverAgents")(function* (
    systemctl: string,
  ) {
    if (hasOtherLiveOwner) return;
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      ownedSlice,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None") return;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return;
    const controlGroup = values.get("ControlGroup") ?? "";
    const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    if (parseCgroupCounter(events, "populated") === 0) return;
    yield* Effect.logWarning("Stopping agents left by a previous server", { slice: ownedSlice });
    const stopped = yield* runner
      .run({
        command: systemctl,
        args: ["--user", "stop", ownedSlice],
        env: hostEnvironment,
        extendEnv: false,
        timeout: "30 seconds",
      })
      .pipe(Effect.option);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop agents left by a previous server", {
        slice: ownedSlice,
        stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
      });
    }
  });

  const systemd = yield* Effect.cached(
    Effect.gen(function* () {
      const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
      if (runtimeDir === undefined || runtimeDir.length === 0) return undefined;
      const resolvedSystemdRun = yield* resolve("systemd-run", hostEnvironment);
      const resolvedSystemctl = yield* resolve("systemctl", hostEnvironment);
      if (resolvedSystemdRun === null || resolvedSystemctl === null) return undefined;
      const systemdRun = anchor(resolvedSystemdRun);
      const systemctl = anchor(resolvedSystemctl);
      yield* stopLeftoverAgents(systemctl);
      const probe = (options: ReadonlyArray<string>) =>
        run(systemdRun, [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          `--slice=${AGENT_SLICE}`,
          ...options,
          "--",
          "true",
        ]).pipe(Effect.map((result) => result._tag === "Some" && result.value.code === 0));
      // Scopes take OOMPolicy from systemd 253; older managers still get scopes.
      const supportsOomPolicy = yield* probe([...SCOPE_OPTIONS, "--property=OOMPolicy=stop"]);
      if (!supportsOomPolicy && !(yield* probe(SCOPE_OPTIONS))) {
        yield* Effect.logInfo("Agent scopes are off: no systemd user manager");
        return undefined;
      }
      const supportsScopeMemory = yield* probe([
        ...SCOPE_OPTIONS,
        ...scopeMemoryOptions(NodeOS.totalmem(), true, {}),
      ]);
      if (!supportsScopeMemory) {
        yield* Effect.logWarning(
          "Could not set per-agent scope memory limits; keeping slice limits",
        );
      }
      const setProperties = Effect.fn("agentScope.setProperties")(function* (
        slice: string,
        properties: ReadonlyArray<string>,
      ) {
        const result = yield* run(systemctl, [
          "--user",
          "set-property",
          "--runtime",
          slice,
          ...properties,
        ]);
        if (result._tag === "Some" && result.value.code === 0) return true;
        yield* Effect.logWarning("Could not set resource limits on an agents slice", {
          slice,
          properties,
          stderr: result._tag === "Some" ? result.value.stderr.trim() : undefined,
        });
        return false;
      });
      // VMs and containers can resize RAM live, so each launch re-checks the total
      // the limits came from. A failed update is retried by the next launch.
      // An unreadable meminfo keeps the throttle, as before swap was checked.
      const readHasSwap = fileSystem.readFileString("/proc/meminfo").pipe(
        Effect.map((text) => /^SwapTotal:\s*0 kB$/m.exec(text) === null),
        Effect.orElseSucceed(() => true),
      );
      let applied: { max: number; high: number } | undefined;
      const memoryLimitsLock = yield* Semaphore.make(1);
      const applyMemoryLimits = memoryLimitsLock.withPermits(1)(
        Effect.gen(function* () {
          const hostHasSwap = yield* readHasSwap;
          const slice = yield* findAgentSlice(systemctl);
          const sliceCgroup = slice === undefined ? undefined : path.join(CGROUP_ROOT, slice);
          const hasSwap =
            hostHasSwap &&
            (sliceCgroup === undefined || (yield* cgroupAllowsSwap(sliceCgroup, readFile)));
          const desired = agentSliceMemoryLimits(NodeOS.totalmem(), hasSwap);
          let max = desired.max;
          let high = desired.high === "infinity" ? Infinity : desired.high;
          if (sliceCgroup !== undefined) {
            const parent = path.dirname(sliceCgroup);
            for (const limit of yield* readCgroupMemoryLimits(parent, readFile)) {
              max = Math.min(max, limit.max);
              high = Math.min(high, limit.high);
            }
          }
          high = Number.isFinite(high) ? Math.min(high, max) : high;
          if (applied?.max === max && applied.high === high) {
            return { max, hasSwap, sliceCgroup };
          }
          if (
            yield* setProperties(AGENT_SLICE, [
              `MemoryHigh=${Number.isFinite(high) ? high : "infinity"}`,
              `MemoryMax=${max}`,
            ])
          ) {
            applied = { max, high };
          }
          return { max: Math.min(max, applied?.max ?? max), hasSwap, sliceCgroup };
        }),
      );
      const { max: effectiveCap } = yield* applyMemoryLimits;
      yield* setProperties(AGENTS_PARENT_SLICE, AGENTS_PARENT_PROPERTIES);
      yield* Effect.logInfo("Agent scopes are on", {
        slice: AGENT_SLICE,
        effectiveCap,
        oomPolicy: supportsOomPolicy,
      });
      return {
        systemdRun,
        systemctl,
        runtimeDir,
        supportsOomPolicy,
        supportsScopeMemory,
        applyMemoryLimits,
      };
    }),
  );

  // Layer acquisition is the startup barrier: recovery must not terminalize or
  // continue old runs while a previous server's providers can still execute.
  yield* systemd;

  // `shared` scopes serve other threads too: tracked only for OOM diagnosis on old systemd.
  const scopeByThread = new Map<string, { unit: string; oomKilled: boolean; shared: boolean }>();

  const readScope = Effect.fn("agentScope.readScope")(function* (systemctl: string, unit: string) {
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      unit,
      "--property=LoadState,ActiveState,Result,OOMPolicy,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return undefined;
    const values = parseKeyValues(shown.value.stdout);
    const controlGroup = values.get("ControlGroup") ?? "";
    const memoryEvents = controlGroup ? yield* readCgroupFile(controlGroup, "memory.events") : "";
    const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    const populated = parseCgroupCounter(cgroupEvents, "populated");
    return {
      loadState: values.get("LoadState") ?? "",
      activeState: values.get("ActiveState") ?? "",
      result: values.get("Result") ?? "",
      oomPolicy: values.get("OOMPolicy") ?? "",
      oomKills: parseCgroupCounter(memoryEvents, "oom_kill"),
      populated: populated === undefined ? undefined : populated === 1,
    } satisfies ScopeState;
  });

  const clearFailed = Effect.fn("agentScope.clearFailed")(function* (
    systemctl: string,
    unit: string,
  ) {
    for (let attempt = 0; attempt < CLEAR_FAILED_ATTEMPTS; attempt++) {
      const state = yield* readScope(systemctl, unit);
      if (state === undefined) return;
      if (state.activeState === "failed") {
        yield* run(systemctl, ["--user", "reset-failed", unit]);
        return;
      }
      if (state.activeState !== "deactivating") return;
      yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
    }
  });

  const forget = (systemctl: string, unit: string) =>
    clearFailed(systemctl, unit).pipe(Effect.forkIn(layerScope), Effect.asVoid);

  const reapUncommitted = Effect.fn("agentScope.reapUncommitted")(function* (
    systemctl: string,
    unit: string,
  ) {
    let stopIssued = false;
    for (let attempt = 0; attempt < CLEAR_FAILED_ATTEMPTS; attempt++) {
      const state = yield* readScope(systemctl, unit);
      if (state === undefined || state.loadState !== "loaded") return;
      if (state.activeState === "failed") {
        yield* run(systemctl, ["--user", "reset-failed", unit]);
        return;
      }
      if (state.activeState === "active") {
        if (!stopIssued) {
          stopIssued = true;
          yield* run(systemctl, ["--user", "stop", "--no-block", unit]);
        }
        yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
        continue;
      }
      if (state.activeState === "deactivating") {
        yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
        continue;
      }
      return;
    }
  });

  // R66 + R67: Serialize over-capacity scope eviction through a single layer-scoped sliding queue
  // consumer started once at layer construction so launch cancellation can never strand a latch.
  const evictionQueue = yield* Queue.sliding<string>(1);
  const drainEvictionsOnce = Effect.fn("agentScope.drainEvictionsOnce")(function* (
    systemctl: string,
  ) {
    const inspectedLive = new Set<string>();
    while (scopeByThread.size > MAX_TRACKED_THREADS) {
      let candidate:
        | readonly [string, { unit: string; oomKilled: boolean; shared: boolean }]
        | undefined;
      for (const entry of scopeByThread.entries()) {
        if (!inspectedLive.has(entry[0])) {
          candidate = entry;
          break;
        }
      }
      if (candidate === undefined) break;
      const [threadId, tracked] = candidate;
      const state = yield* readScope(systemctl, tracked.unit);
      if (scopeByThread.get(threadId) !== tracked) continue;
      scopeByThread.delete(threadId);
      const status = state === undefined ? "running" : classifyScope(state);
      if (status === "running" || status === "stopping") {
        scopeByThread.set(threadId, tracked);
        inspectedLive.add(threadId);
        continue;
      }
      yield* forget(systemctl, tracked.unit);
    }
  });
  yield* Effect.forever(
    Queue.take(evictionQueue).pipe(
      Effect.flatMap((systemctl) => drainEvictionsOnce(systemctl).pipe(Effect.ignore)),
    ),
  ).pipe(Effect.forkIn(layerScope));

  // R65 + R66 + R67: Publish the thread-to-scope mapping synchronously and trigger background
  // `forget` / serialized queue eviction so deferred `commitScope` never blocks event delivery.
  const track = Effect.fn("agentScope.track")(function* (
    systemctl: string,
    threadId: string,
    unit: string | undefined,
    shared = false,
  ) {
    const previous = scopeByThread.get(threadId);
    scopeByThread.delete(threadId);
    if (unit !== undefined) scopeByThread.set(threadId, { unit, oomKilled: false, shared });
    if (previous !== undefined) {
      yield* forget(systemctl, previous.unit).pipe(Effect.ignore, Effect.forkIn(layerScope));
    }
    if (scopeByThread.size > MAX_TRACKED_THREADS) {
      yield* Queue.offer(evictionQueue, systemctl);
    }
  });

  const oomKilled: AgentScopeShape["oomKilled"] = Effect.fn("agentScope.oomKilled")(
    function* (threadId) {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return false;
      if (tracked.oomKilled) return true;
      const scope = yield* systemd;
      if (scope === undefined) return false;
      for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
        const state = yield* readScope(scope.systemctl, tracked.unit);
        if (state === undefined) return false;
        const status = classifyScope(state);
        if (status === "running") return false;
        if (status === "stopping") {
          yield* Effect.sleep(STOPPING_POLL_INTERVAL);
          continue;
        }
        yield* forget(scope.systemctl, tracked.unit);
        if (status === "gone") return false;
        yield* Effect.logWarning("Agent scope was killed: out of memory", {
          threadId,
          unit: tracked.unit,
        });
        tracked.oomKilled = true;
        return true;
      }
      return false;
    },
  );

  const stop = Effect.fn("AgentScope.stop")(function* (unit: string) {
    if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    const state = yield* readScope(scope.systemctl, unit);
    if (
      state === undefined ||
      state.loadState !== "loaded" ||
      state.activeState !== "active" ||
      state.result === "oom-kill" ||
      state.populated === false
    )
      return;
    // The kernel counts OOM kills before signaling the victim. Let OOMPolicy
    // record the result before a manual stop can overwrite it; an unreadable
    // counter cannot rule out that race. Older managers need us to stop it, and
    // a continuing shared scope records no OOM result: a tool's past kill stays counted.
    if (
      scope.supportsOomPolicy &&
      state.oomPolicy !== "continue" &&
      (state.oomKills === undefined || state.oomKills > 0)
    )
      return;
    const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop an exited agent's scope", {
        unit,
        exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
      });
    }
  });

  const kill: AgentScopeShape["kill"] = Effect.fn("AgentScope.kill")(function* (threadId) {
    const tracked = scopeByThread.get(threadId);
    if (tracked === undefined || tracked.shared) return false;
    const scope = yield* systemd;
    if (scope === undefined) return false;
    const shown = yield* run(scope.systemctl, [
      "--user",
      "show",
      tracked.unit,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return false;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return false;
    const controlGroup = values.get("ControlGroup") ?? "";
    // cgroup.kill (Linux 5.14+) kills the whole tree at once; systemd's kill is the fallback.
    const killedByCgroup =
      controlGroup.length > 0 &&
      (yield* fileSystem
        .writeFileString(path.join("/sys/fs/cgroup", controlGroup, "cgroup.kill"), "1")
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
    if (killedByCgroup) return true;
    const killed = yield* run(scope.systemctl, [
      "--user",
      "kill",
      "--signal=SIGKILL",
      tracked.unit,
    ]);
    return killed._tag === "Some" && killed.value.code === 0;
  });

  const controlGroups: AgentScopeShape["controlGroups"] = Effect.gen(function* () {
    const scope = yield* systemd;
    if (scope === undefined) return undefined;
    const slice = yield* findAgentSlice(scope.systemctl);
    if (slice === undefined) return undefined;
    const ownedControlGroup = path.join(slice, ownedSlice);
    const root = path.join(CGROUP_ROOT, slice);
    const entries = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    const threadByUnit = new Map(
      [...scopeByThread].flatMap(([threadId, tracked]) =>
        tracked.shared ? [] : [[tracked.unit, threadId] as const],
      ),
    );
    const scopes: Array<AgentControlGroups["scopes"][number]> = [];
    for (const unit of entries) {
      const group = path.join(slice, unit);
      if (unit.startsWith("app-t3code-agents-") && unit.endsWith(".slice")) {
        const children = yield* fileSystem
          .readDirectory(path.join(root, unit))
          .pipe(Effect.orElseSucceed(() => []));
        for (const child of children) {
          const agent = /^t3code-(.+)-[0-9a-f]{8}\.scope$/.exec(child)?.[1];
          if (agent !== undefined) {
            scopes.push({
              path: path.join(group, child),
              threadId: group === ownedControlGroup ? threadByUnit.get(child) : undefined,
              agent,
            });
          }
        }
      } else if (unit.endsWith(".scope") || unit.endsWith(".service")) {
        scopes.push({
          path: group,
          threadId: threadByUnit.get(unit),
          agent: /^t3code-(.+)-[0-9a-f]{8}\.scope$/.exec(unit)?.[1] ?? unit,
        });
      }
    }
    return { slice, scopes };
  });

  const clear: AgentScopeShape["clear"] = Effect.fn("agentScope.clear")(function* (threadId) {
    if (!scopeByThread.has(threadId)) return;
    const scope = yield* systemd;
    if (scope !== undefined) yield* track(scope.systemctl, threadId, undefined);
  });

  return {
    wrap: Effect.fn("AgentScope.wrap")(function* ({
      command,
      args,
      name,
      threadId,
      env,
      survivesRestart,
      shared,
      deferredTracking,
    }): Effect.fn.Return<AgentScopeCommand> {
      const resolved = yield* resolve(command, env ?? hostEnvironment);
      if (resolved === null) return { command, args } satisfies AgentScopeCommand;
      const scope = yield* systemd;
      const isBareCommand = !command.includes("/");
      const makePrepareSpawn =
        (
          targetCommand: string,
          targetArgs: ReadonlyArray<string>,
          systemdScope?: AgentSystemdScope,
        ) =>
        (
          childEnv: NodeJS.ProcessEnv,
          extraArgs: ReadonlyArray<string> = [],
        ): AgentScopePreparedSpawn => {
          const allTargetArgs = [...targetArgs, ...extraArgs];
          const handoffScript = buildPosixEnvHandoffScript(hostEnvironment, childEnv);
          if (handoffScript === null) {
            const direct = agentScopeCommand({
              command: targetCommand,
              args: allTargetArgs,
              ...(systemdScope === undefined ? {} : { scope: systemdScope }),
              shell,
            });
            return {
              command: direct.command,
              args: direct.args,
              env: hostEnvironment,
              cleanup: () => {},
            };
          }
          const envFileDir =
            (envHandoffDir === undefined ? undefined : ensurePrivateEnvDir(envHandoffDir)) ??
            resolveEnvHandoffDir();
          if (envFileDir === undefined) {
            throw new Error("Could not create a private 0700 directory for agent env handoff.");
          }
          const envFilePath = path.join(envFileDir, `.t3-agent-env-${NodeCrypto.randomUUID()}.sh`);
          // R64: Establish exclusive ownership via `openSync("wx")` before writing so EEXIST
          // never touches another owner's file and a partial write always unlinks our file.
          const envFd = NodeFS.openSync(envFilePath, "wx", 0o600);
          try {
            NodeFS.writeFileSync(envFd, handoffScript, "utf8");
          } catch (error) {
            try {
              NodeFS.unlinkSync(envFilePath);
            } catch {
              // Best-effort cleanup of a partial write on the file we exclusively created.
            }
            throw error;
          } finally {
            try {
              NodeFS.closeSync(envFd);
            } catch {
              // Ignore close error on cleanup path.
            }
          }
          let cleaned = false;
          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            void NodeFSP.unlink(envFilePath).catch(() => {
              // Already unlinked by the inner shell handoff before exec.
            });
          };
          const inner = agentScopeEnvHandoffArgs({
            shell,
            envFilePath,
            ...(rmPath === undefined ? {} : { rmPath }),
            ...(rmPath === undefined && nodePath !== undefined ? { nodePath } : {}),
            command: targetCommand,
            args: allTargetArgs,
          });
          const wrapped = agentScopeCommand({
            command: inner.command,
            args: inner.args,
            ...(systemdScope === undefined ? {} : { scope: systemdScope }),
            shell,
          });
          return {
            command: wrapped.command,
            args: wrapped.args,
            env: hostEnvironment,
            cleanup,
          };
        };
      const makePrepareSpawnEffect =
        (
          targetCommand: string,
          targetArgs: ReadonlyArray<string>,
          systemdScope?: AgentSystemdScope,
        ) =>
        (
          childEnv: NodeJS.ProcessEnv,
          extraArgs: ReadonlyArray<string> = [],
        ): Effect.Effect<AgentScopePreparedSpawn, AgentScopeEnvHandoffError> =>
          Effect.gen(function* () {
            const buildPrepared = (
              envFilePath: string | undefined,
              cleanup: () => void,
              baseArgs: ReadonlyArray<string>,
              overlayTargetEnv?: NodeJS.ProcessEnv,
            ): AgentScopePreparedSpawn => {
              const overlay =
                overlayTargetEnv === undefined
                  ? null
                  : buildPosixEnvOverlay(
                      childEnv,
                      overlayTargetEnv,
                      NodeCrypto.randomUUID().slice(0, 12),
                    );
              const env =
                overlay === null
                  ? hostEnvironment
                  : { ...hostEnvironment, ...overlay.outerEnvOverrides };
              if (envFilePath === undefined && overlay === null) {
                const direct = agentScopeCommand({
                  command: targetCommand,
                  args: baseArgs,
                  ...(systemdScope === undefined ? {} : { scope: systemdScope }),
                  shell,
                });
                return {
                  command: direct.command,
                  args: direct.args,
                  env,
                  cleanup,
                  withEnvOverrides: (nextTargetEnv, nextExtraArgs = []) =>
                    buildPrepared(
                      undefined,
                      cleanup,
                      [...targetArgs, ...nextExtraArgs],
                      nextTargetEnv,
                    ),
                };
              }
              const inner = agentScopeEnvHandoffArgs({
                shell,
                ...(envFilePath === undefined ? {} : { envFilePath }),
                ...(rmPath === undefined ? {} : { rmPath }),
                ...(rmPath === undefined && nodePath !== undefined ? { nodePath } : {}),
                ...(overlay === null ? {} : { overlayScript: overlay.script }),
                command: targetCommand,
                args: baseArgs,
              });
              const wrapped = agentScopeCommand({
                command: inner.command,
                args: inner.args,
                ...(systemdScope === undefined ? {} : { scope: systemdScope }),
                shell,
              });
              return {
                command: wrapped.command,
                args: wrapped.args,
                env,
                cleanup,
                withEnvOverrides: (nextTargetEnv, nextExtraArgs = []) =>
                  buildPrepared(
                    envFilePath,
                    cleanup,
                    [...targetArgs, ...nextExtraArgs],
                    nextTargetEnv,
                  ),
              };
            };

            const allTargetArgs = [...targetArgs, ...extraArgs];
            const handoffScript = buildPosixEnvHandoffScript(hostEnvironment, childEnv);
            if (handoffScript === null) {
              return buildPrepared(undefined, () => {}, allTargetArgs);
            }
            // R67 + R68: Perform private handoff directory verification and exclusive file creation
            // asynchronously under a bounded deadline. Keep cleanup ownership alive across
            // `handle.close()` and external Effect interruption so a late-settling timeout or
            // interrupted open/write/close can never strand a credential-bearing handoff file.
            let handoffAborted = false;
            let createdEnvFilePath: string | undefined;
            const abortHandoff = () => {
              handoffAborted = true;
              if (createdEnvFilePath !== undefined) {
                void NodeFSP.unlink(createdEnvFilePath).catch(() => {});
              }
            };
            const maybeEnvFilePath = yield* Effect.tryPromise({
              try: async () => {
                const envFileDir =
                  (envHandoffDir === undefined
                    ? undefined
                    : await ensurePrivateEnvDirAsync(envHandoffDir)) ??
                  (await resolveEnvHandoffDirAsync());
                if (envFileDir === undefined) {
                  throw new AgentScopeEnvHandoffError({
                    detail: "Could not create a private 0700 directory for agent env handoff.",
                  });
                }
                if (handoffAborted) {
                  throw new AgentScopeEnvHandoffError({
                    detail: "Timed out preparing private agent env handoff file.",
                  });
                }
                const envFilePath = path.join(
                  envFileDir,
                  `.t3-agent-env-${NodeCrypto.randomUUID()}.sh`,
                );
                const handle = await NodeFSP.open(envFilePath, "wx", 0o600);
                createdEnvFilePath = envFilePath;
                let writeSucceeded = false;
                try {
                  if (handoffAborted) {
                    throw new AgentScopeEnvHandoffError({
                      detail: "Timed out preparing private agent env handoff file.",
                    });
                  }
                  await handle.writeFile(handoffScript, "utf8");
                  writeSucceeded = true;
                } finally {
                  await handle.close().catch(() => {});
                  if (!writeSucceeded || handoffAborted) {
                    await NodeFSP.unlink(envFilePath).catch(() => {});
                  }
                }
                if (handoffAborted) {
                  throw new AgentScopeEnvHandoffError({
                    detail: "Timed out preparing private agent env handoff file.",
                  });
                }
                return envFilePath;
              },
              catch: (cause) =>
                isAgentScopeEnvHandoffError(cause)
                  ? cause
                  : new AgentScopeEnvHandoffError({
                      detail:
                        cause instanceof Error
                          ? cause.message
                          : `Agent env handoff failed: ${String(cause)}`,
                      cause,
                    }),
            }).pipe(
              Effect.onInterrupt(() => Effect.sync(abortHandoff)),
              Effect.timeoutOption("5 seconds"),
            );
            if (Option.isNone(maybeEnvFilePath)) {
              abortHandoff();
              return yield* new AgentScopeEnvHandoffError({
                detail: "Timed out preparing private agent env handoff file.",
              });
            }
            const envFilePath = maybeEnvFilePath.value;
            let cleaned = false;
            const cleanup = () => {
              if (cleaned) return;
              cleaned = true;
              void NodeFSP.unlink(envFilePath).catch(() => {});
            };
            return buildPrepared(envFilePath, cleanup, allTargetArgs);
          });
      if (scope === undefined) {
        const targetCommand = isBareCommand ? anchor(resolved) : resolved;
        return {
          ...agentScopeCommand({
            command: targetCommand,
            args,
            shell,
          }),
          prepareSpawn: makePrepareSpawn(targetCommand, args),
          prepareSpawnEffect: makePrepareSpawnEffect(targetCommand, args),
        } satisfies AgentScopeCommand;
      }
      const { max: effectiveCap, hasSwap, sliceCgroup } = yield* scope.applyMemoryLimits;
      const destCgroup =
        sliceCgroup === undefined
          ? undefined
          : survivesRestart === true
            ? sliceCgroup
            : path.join(sliceCgroup, ownedSlice);
      const scopeHasSwap =
        hasSwap && (destCgroup === undefined || (yield* cgroupAllowsSwap(destCgroup, readFile)));
      const unit = `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.scope`;
      // A continuing shared scope cannot attribute a tool's OOM to one thread.
      // Clear the launch thread's previous scope instead.
      const continuing = shared === true && scope.supportsOomPolicy;
      const owned = threadId !== undefined && !continuing;
      let scopeCommitted = false;
      const commitScope =
        threadId === undefined
          ? undefined
          : Effect.suspend(() => {
              scopeCommitted = true;
              return track(scope.systemctl, threadId, owned ? unit : undefined, shared === true);
            });
      const discardScope =
        deferredTracking === true && owned
          ? Effect.suspend(() =>
              scopeCommitted
                ? Effect.void
                : reapUncommitted(scope.systemctl, unit).pipe(
                    Effect.forkIn(layerScope),
                    Effect.asVoid,
                  ),
            )
          : undefined;
      if (commitScope !== undefined && deferredTracking !== true) {
        yield* commitScope;
      }
      const systemdScope: AgentSystemdScope = {
        systemdRun: scope.systemdRun,
        runtimeDir: scope.runtimeDir,
        slice: survivesRestart === true ? AGENT_SLICE : ownedSlice,
        unit,
        // Without an owning thread nothing reads the result, so let systemd
        // unload the unit even when it fails.
        options: [
          ...SCOPE_OPTIONS,
          ...(scope.supportsOomPolicy
            ? [`--property=OOMPolicy=${continuing ? "continue" : "stop"}`]
            : []),
          ...(!shared && scope.supportsScopeMemory
            ? scopeMemoryOptions(effectiveCap, scopeHasSwap, hostEnvironment)
            : []),
          ...(owned ? [] : ["--collect"]),
        ],
      };
      const anchoredTarget = anchor(resolved);
      return {
        ...agentScopeCommand({ command: anchoredTarget, args, scope: systemdScope, shell }),
        unit,
        prepareSpawn: makePrepareSpawn(anchoredTarget, args, systemdScope),
        prepareSpawnEffect: makePrepareSpawnEffect(anchoredTarget, args, systemdScope),
        ...(deferredTracking === true && commitScope !== undefined ? { commitScope } : {}),
        ...(discardScope !== undefined ? { discardScope } : {}),
      } satisfies AgentScopeCommand;
    }),
    oomKilled,
    stop,
    kill,
    controlGroups,
    clear,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provideMerge(ProviderProcesses.layer),
);
