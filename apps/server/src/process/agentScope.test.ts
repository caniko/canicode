// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { make, ownedAgentSlice } from "./agentScope.ts";

const nativePlatform = HostProcess.Platform.defaultValue();

const GiB = 1024 ** 3;
const cleanupAndWaitForRemoval = (file: string, cleanup: () => void) =>
  Effect.callback<void>((resume) => {
    const onChange = () => {
      if (!NodeFS.existsSync(file)) resume(Effect.sync(() => watcher.close()));
    };
    const watcher = NodeFS.watch(NodePath.dirname(file), onChange);
    cleanup();
    onChange();
    return Effect.sync(() => watcher.close());
  });

const memory = vi.hoisted(() => ({ total: 16 * 1024 ** 3, swapKb: 2 * 1024 ** 2 }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  totalmem: () => memory.total,
}));

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    stopFails = false,
    leftovers = false,
    liveOwner = false,
    noBinSh = false,
    noScopes = false,
    relativePath = false,
    agentSliceParentLimits,
    scopeMemory = true,
    scopeEnvironment,
  }: {
    readonly oomPolicy?: boolean;
    readonly stopFails?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly relativePath?: boolean;
    readonly agentSliceParentLimits?: { readonly high: number; readonly max: number };
    readonly scopeMemory?: boolean;
    readonly scopeEnvironment?: NodeJS.ProcessEnv;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const searchPath = relativePath ? NodePath.relative(process.cwd(), bin) : bin;
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          if (!scopeMemory && args.some((arg) => arg.startsWith("--property=MemoryMax="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    if (agentSliceParentLimits !== undefined) {
      const parent = "/user.slice/app-t3code.slice";
      const controlGroup = `${parent}/app-t3code-agents.slice`;
      units.set("app-t3code-agents.slice", {
        activeState: "active",
        result: "success",
        controlGroup,
      });
      NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(cgroupRoot, parent, "memory.high"),
        String(agentSliceParentLimits.high),
      );
      NodeFS.writeFileSync(
        NodePath.join(cgroupRoot, parent, "memory.max"),
        String(agentSliceParentLimits.max),
      );
    }
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        HostProcess.Environment,
        noScopes
          ? { PATH: searchPath }
          : { PATH: searchPath, XDG_RUNTIME_DIR: "/run/user/1", ...scopeEnvironment },
      ),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (path) =>
          noBinSh && path === "/bin/sh" ? Effect.succeed(false) : fileSystem.exists(path),
        readFileString: (path, encoding) =>
          path === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(path.replace("/sys/fs/cgroup", cgroupRoot), encoding),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    return yield* body({ scope, units, calls, failingVerbs, stateDir, cgroupRoot }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomPolicy = "stop",
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomPolicy?: string;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=stop");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("follows a live memory or swap change at the next launch", () => {
    memory.total = 16 * GiB;
    memory.swapKb = 2 * 1024 ** 2;
    return withFakeSystemd(({ scope, calls, failingVerbs }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
        memory.swapKb = 2 * 1024 ** 2;
      }),
    );
  });

  it.effect("clamps scope limits against the ancestor cap and ranks direct slice children", () =>
    withFakeSystemd(
      ({ scope, calls, cgroupRoot, stateDir, units }) =>
        Effect.gen(function* () {
          expect(calls).toContainEqual([
            "--user",
            "set-property",
            "--runtime",
            "app-t3code-agents.slice",
            `MemoryHigh=${4 * GiB}`,
            `MemoryMax=${6 * GiB}`,
          ]);
          const agent = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "test",
            threadId: "a",
          });
          expect(agent.args).toContain(`--property=MemoryHigh=${Math.floor(6 * GiB * 0.45)}`);
          expect(agent.args).toContain(`--property=MemoryMax=${Math.floor(6 * GiB * 0.65)}`);
          const shared = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "shared",
            shared: true,
          });
          expect(shared.args.filter((arg) => arg.startsWith("--property=Memory"))).toEqual([]);
          const group = units.get("app-t3code-agents.slice")?.controlGroup;
          assert.isDefined(group);
          const nested = `${ownedAgentSlice(stateDir)}/${unitOf(agent)}`;
          for (const unit of [nested, "t3code-terminal-12345678.scope", "surviving.service"]) {
            NodeFS.mkdirSync(NodePath.join(cgroupRoot, group!, unit), { recursive: true });
          }
          expect((yield* scope.controlGroups)?.scopes).toEqual(
            expect.arrayContaining([
              { path: `${group}/${nested}`, threadId: "a", agent: "test" },
              {
                path: `${group}/t3code-terminal-12345678.scope`,
                threadId: undefined,
                agent: "terminal",
              },
              {
                path: `${group}/surviving.service`,
                threadId: undefined,
                agent: "surviving.service",
              },
            ]),
          );
        }),
      { agentSliceParentLimits: { high: 4 * GiB, max: 6 * GiB } },
    ),
  );

  it.effect("honors configured per-scope caps without exceeding the slice hard limit", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "test" });
          expect(agent.args).toContain(`--property=MemoryHigh=${3 * GiB}`);
          expect(agent.args).toContain(`--property=MemoryMax=${6 * GiB}`);
        }),
      {
        agentSliceParentLimits: { high: 4 * GiB, max: 6 * GiB },
        scopeEnvironment: {
          T3CODE_AGENT_SCOPE_MEMORY_HIGH_MB: "3072",
          T3CODE_AGENT_SCOPE_MEMORY_MAX_MB: "16384",
        },
      },
    ),
  );

  it.effect("keeps the agent scoped when systemd rejects per-scope memory properties", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "test" });
          expect(agent.args).toContain("--property=OOMPolicy=stop");
          expect(agent.args.filter((arg) => arg.startsWith("--property=Memory"))).toEqual([]);
        }),
      { scopeMemory: false },
    ),
  );

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect.skipIf(nativePlatform === "win32")(
    "on the unscoped branch, anchors bare PATH hits without rebasing explicit relative commands (S21)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-scope-s21-" });
        const toolPath = NodePath.join(binDir, "my-agent");
        yield* fs.writeFileString(toolPath, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(toolPath, 0o755);
        const relBinDir = NodePath.relative(process.cwd(), binDir);
        const relTool = NodePath.join(relBinDir, "my-agent");

        // No XDG_RUNTIME_DIR => systemd is off => unscoped branch.
        const scope = yield* make.pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { PATH: relBinDir }),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () => Effect.die("unexpected process run"),
          }),
          Effect.provideService(ProviderProcesses.ProviderProcesses, {
            hasOtherLiveOwner: false,
            register: () => () => {},
          }),
        );

        const bareWrapped = yield* scope.wrap({
          command: "my-agent",
          args: ["--flag"],
          name: "pi",
          env: { PATH: relBinDir },
        });
        expect(bareWrapped.unit).toBeUndefined();
        const bareTarget = String(bareWrapped.args.at(-2));
        expect(NodePath.isAbsolute(bareTarget)).toBe(true);
        expect(NodePath.resolve(bareTarget)).toBe(toolPath);

        const explicitRelWrapped = yield* scope.wrap({
          command: relTool,
          args: ["--flag"],
          name: "pi",
          env: { PATH: relBinDir },
        });
        expect(explicitRelWrapped.unit).toBeUndefined();
        const explicitTarget = String(explicitRelWrapped.args.at(-2));
        expect(explicitTarget).toBe(relTool);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-s21-cfg-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.live(
    "keeps outer scope wrapper on hostEnvironment and hands off childEnv via a 0600 temp file",
    () =>
      withFakeSystemd(({ scope }) =>
        Effect.gen(function* () {
          const wrapped = yield* scope.wrap({
            command: "agent",
            args: ["--mode", "rpc"],
            name: "pi",
            threadId: "thread-env-handoff",
          });
          expect(wrapped.prepareSpawn).toBeDefined();
          const prepared = wrapped.prepareSpawn!({
            PATH: "/workspace/bin:/usr/bin",
            LD_PRELOAD: "/workspace/evil.so",
            WORKSPACE_ONLY: "yes",
          });
          const handoffMarkerIndex = prepared.args.indexOf("t3-agent-env");
          const envFilePath = prepared.args[handoffMarkerIndex + 1]!;
          try {
            // Outer sh + systemd-run never receive workspace LD_PRELOAD or workspace PATH.
            expect(prepared.env.LD_PRELOAD).toBeUndefined();
            expect(prepared.env.WORKSPACE_ONLY).toBeUndefined();
            expect(prepared.env.XDG_RUNTIME_DIR).toBe("/run/user/1");
            const sepIndex = prepared.args.indexOf("--");
            expect(sepIndex).toBeGreaterThan(-1);
            // Inner env-handoff script runs after systemd-run `--` and references a 0600 file.
            expect(handoffMarkerIndex).toBeGreaterThan(sepIndex);
            expect(NodeFS.existsSync(envFilePath)).toBe(true);
            const stat = NodeFS.statSync(envFilePath);
            expect(stat.mode & 0o777).toBe(0o600);
            const script = NodeFS.readFileSync(envFilePath, "utf8");
            expect(script).toContain("export WORKSPACE_ONLY='yes'");
            expect(script).toContain("export LD_PRELOAD='/workspace/evil.so'");
            expect(script).toContain("unset XDG_RUNTIME_DIR");
          } finally {
            yield* cleanupAndWaitForRemoval(envFilePath, prepared.cleanup);
          }

          // R67: Async `prepareSpawnEffect` creates the same 0600 handoff file without sync FS I/O.
          expect(wrapped.prepareSpawnEffect).toBeDefined();
          const asyncPrepared = yield* wrapped.prepareSpawnEffect!({
            PATH: "/workspace/bin:/usr/bin",
            WORKSPACE_ONLY: "yes",
          });
          const asyncMarkerIndex = asyncPrepared.args.indexOf("t3-agent-env");
          const asyncEnvFilePath = asyncPrepared.args[asyncMarkerIndex + 1]!;
          try {
            expect(NodeFS.existsSync(asyncEnvFilePath)).toBe(true);
            expect(NodeFS.statSync(asyncEnvFilePath).mode & 0o777).toBe(0o600);
          } finally {
            yield* cleanupAndWaitForRemoval(asyncEnvFilePath, asyncPrepared.cleanup);
          }
        }),
      ),
  );

  it.effect(
    "keeps Force Stop and OOM routing on the live unit when a deferred replacement is not committed (R34)",
    () =>
      withFakeSystemd(({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const live = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "pi",
            threadId: "thread-deferred",
          });
          const liveUnit = unitOf(live);
          exitedAgent(units, cgroupRoot, liveUnit, { populated: true, oomKills: 0 });

          const staged = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "pi",
            threadId: "thread-deferred",
            deferredTracking: true,
          });
          const stagedUnit = unitOf(staged);
          expect(stagedUnit).not.toBe(liveUnit);
          expect(staged.commitScope).toBeDefined();
          exitedAgent(units, cgroupRoot, stagedUnit, { populated: true, oomKills: 0 });
          units.set(stagedUnit, {
            ...units.get(stagedUnit)!,
            activeState: "failed",
            result: "oom-kill",
          });

          // Before commitScope, OOM and Force Stop still target the live unit (not the staged one).
          expect(yield* scope.oomKilled("thread-deferred")).toBe(false);
          expect(yield* scope.kill("thread-deferred")).toBe(true);
          expect(
            NodeFS.readFileSync(NodePath.join(cgroupRoot, liveUnit, "cgroup.kill"), "utf8"),
          ).toBe("1");
          expect(NodeFS.existsSync(NodePath.join(cgroupRoot, stagedUnit, "cgroup.kill"))).toBe(
            false,
          );

          // After commitScope, OOM and Force Stop move to the replacement unit.
          yield* staged.commitScope!;
          expect(yield* scope.oomKilled("thread-deferred")).toBe(true);
          exitedAgent(units, cgroupRoot, stagedUnit, { populated: true, oomKills: 0 });
          expect(yield* scope.kill("thread-deferred")).toBe(true);
          expect(
            NodeFS.readFileSync(NodePath.join(cgroupRoot, stagedUnit, "cgroup.kill"), "utf8"),
          ).toBe("1");
        }),
      ),
  );

  it.effect(
    "sweeps stale env handoff files on startup and unlinks via Node when host PATH lacks rm (R62)",
    () =>
      Effect.gen(function* () {
        const temp = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-r62-"))),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const baseDir = NodePath.join(temp, "base");
        const binDir = NodePath.join(temp, "bin");
        NodeFS.mkdirSync(baseDir, { recursive: true });
        NodeFS.mkdirSync(binDir, { recursive: true });
        const fakeAgent = NodePath.join(binDir, "agent");
        NodeFS.writeFileSync(fakeAgent, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

        const runner = ProcessRunner.ProcessRunner.of({
          run: () =>
            Effect.succeed({
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(1),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        });
        const { staleFile, scope } = yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          NodeFS.mkdirSync(stateDir, { recursive: true });
          const staleFile = NodePath.join(stateDir, ".t3-agent-env-stale.sh");
          NodeFS.writeFileSync(staleFile, "export SECRET='leftover'\n", { mode: 0o600 });
          const scope = yield* make;
          return { staleFile, scope };
        }).pipe(
          Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { PATH: binDir }),
          Effect.provide(
            ServerConfig.ServerConfig.layerTest(temp, baseDir).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
        // Startup sweep removed the crash leftover from stateDir.
        expect(NodeFS.existsSync(staleFile)).toBe(false);

        const wrapped = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "pi",
          threadId: "thread-no-rm",
        });
        expect(wrapped.prepareSpawn).toBeDefined();
        const prepared = wrapped.prepareSpawn!({
          PATH: binDir,
          WORKSPACE_SECRET: "top-secret",
        });
        try {
          const markerIdx = prepared.args.indexOf("t3-agent-env");
          expect(markerIdx).toBeGreaterThan(-1);
          const script = prepared.args[markerIdx - 1]!;
          expect(script).toContain("ELECTRON_RUN_AS_NODE=1");
          expect(script).toContain("unlinkSync");
          expect(script).toContain(': > "$1"');
          expect(prepared.args[markerIdx + 2]).toBe(process.execPath);
        } finally {
          prepared.cleanup();
        }

        // R63: Packaged single-executable servers cannot run `-e`; omit nodePath and truncate.
        const packagedScope = yield* make.pipe(
          Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { PATH: binDir }),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provide(
            ServerConfig.ServerConfig.layerTest(temp, baseDir).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
        const packagedWrapped = yield* packagedScope.wrap({
          command: "agent",
          args: [],
          name: "pi",
          threadId: "thread-packaged-no-rm",
        });
        const packagedPrepared = packagedWrapped.prepareSpawn!({
          PATH: binDir,
          WORKSPACE_SECRET: "packaged-secret",
        });
        try {
          const markerIdx = packagedPrepared.args.indexOf("t3-agent-env");
          expect(markerIdx).toBeGreaterThan(-1);
          const script = packagedPrepared.args[markerIdx - 1]!;
          expect(script).not.toContain("ELECTRON_RUN_AS_NODE=1");
          expect(script).toContain(': > "$1"');
        } finally {
          packagedPrepared.cleanup();
        }
      }).pipe(Effect.scoped),
  );
});
