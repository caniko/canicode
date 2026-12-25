// @effect-diagnostics nodeBuiltinImport:off -- Encode fixtures using direnv's on-disk format.
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import { AcpRegistryCatalog } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { WorkspaceEnvironmentService } from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { Word } from "effect/process/CommandLine";

import { OhMyPiSettings } from "../settings.ts";
import { makeOhMyPiAdapterV2 } from "./adapter.ts";
import { T3_OMP_STOP_DIR_ENV } from "./stopExtension.ts";

const decodeSettings = Schema.decodeEffect(OhMyPiSettings);

const providerHost = (cwd: string, root = cwd) =>
  Layer.mock(ProviderHost.ProviderHost)({
    paths: {
      cwd,
      baseDir: root,
      stateDir: root,
      providerStatusCacheDir: root,
      attachmentsDir: root,
    },
    resolveAttachmentPath: () => null,
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
  });

it.live("rejects changes to a bound wire selection before ACP reconfiguration", () =>
  Effect.gen(function* () {
    const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const instanceId = ProviderInstanceId.make("omp-selection");
    const settings = yield* decodeSettings({});
    const selection = (value: string) => ({
      instanceId,
      model: "primary",
      options: [{ id: "thinking", value }],
    });
    for (const environment of [
      {},
      { CANICODE_OMP_WIRE_PROFILE: "profile" },
      { CANICODE_OMP_WIRE_PROFILE: "profile", CANICODE_POLICY_PACK: "pack" },
    ]) {
      const adapter = yield* makeOhMyPiAdapterV2({
        instanceId,
        settings,
        environment: { HOME: cwd, ...environment },
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(Effect.provide(Layer.merge(Layer.mock(AcpRegistryCatalog)({}), providerHost(cwd))));
      const sessionCapabilities = yield* adapter.getCapabilities();
      const current = selection("medium");
      const plan = (target: ModelSelection) =>
        adapter.planSelectionTransition({ current, target, sessionCapabilities });
      const managed = "CANICODE_OMP_WIRE_PROFILE" in environment;
      for (const target of [selection("high"), { instanceId, model: current.model }]) {
        expect((yield* plan(target)).type).toBe(managed ? "reject" : "apply_on_next_turn");
      }
      if (managed) expect((yield* plan({ ...current, model: "other" })).type).toBe("reject");
      expect((yield* plan(selection("medium"))).type).toBe("apply_on_next_turn");
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
      ),
    ),
  ),
);

it.live("only advertises Neon Extra when the host grants it to the read-only launcher", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const info = yield* fs.stat(root);
    const launcher = `/nix/store/${"a".repeat(32)}-omp-read-only/bin/omp-read-only`;
    const socket = "/run/user/1000/fleetix-agent-proxy/worker-google.sock";
    const host = {
      HOME: root,
      CANICODE_OMP_READ_ONLY_LAUNCHER: launcher,
      CANICODE_OMP_READ_ONLY_ROOT: root,
    };
    const environment = { ...host, CANICODE_OMP_READ_ONLY_EFFORTS: "high,xhigh" };
    for (const [hostEnvironment, expected] of [
      [host, ["low", "high"]],
      [environment, ["high", "xhigh"]],
      [{ ...host, CANICODE_OMP_READ_ONLY_EFFORTS: "high" }, ["high"]],
      [{ ...host, CANICODE_OMP_READ_ONLY_EFFORTS: "low,high" }, undefined],
      [{ ...host, CANICODE_OMP_READ_ONLY_EFFORTS: "medium,high" }, undefined],
      [{ ...host, CANICODE_OMP_READ_ONLY_EFFORTS: "high,high" }, undefined],
      [{ ...host, CANICODE_OMP_READ_ONLY_EFFORTS: "xhigh" }, undefined],
      [{ ...environment, CANICODE_POLICY_PACK: "pack" }, undefined],
      [{ ...environment, CANICODE_OMP_WIRE_PROFILE: "profile" }, undefined],
      [{ ...host, CANICODE_OMP_READ_ONLY_EFFORTS: "high,max" }, undefined],
    ] as const) {
      const adapter = yield* makeOhMyPiAdapterV2({
        instanceId: ProviderInstanceId.make("ohmypi"),
        settings: yield* decodeSettings({}),
        environment,
        hostEnvironment,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.UserId, 1000),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          realPath: (path) =>
            path === socket || path === launcher ? Effect.succeed(path) : fs.realPath(path),
          stat: (path) => {
            if (path === socket)
              return Effect.succeed({
                ...info,
                type: "Socket" as const,
                uid: Option.some(1000),
                mode: 0o600,
              });
            if (path === launcher)
              return Effect.succeed({ ...info, type: "File" as const, mode: 0o555 });
            return fs.stat(path);
          },
        }),
        Effect.provide(Layer.merge(Layer.mock(AcpRegistryCatalog)({}), providerHost(root))),
      );
      const profile = yield* adapter.readOnlyProfile;
      expect(profile?.efforts).toEqual(expected);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
      ),
    ),
  ),
);

it.live("validates optional CANICODE_OMP_SCOPED_READ_ONLY_ROOT as an ancestor directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const ancestor = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const owned = `${ancestor}/owned`;
    const sibling = `${ancestor}/sibling`;
    yield* fs.makeDirectory(owned, { recursive: true });
    yield* fs.makeDirectory(sibling, { recursive: true });
    const info = yield* fs.stat(owned);
    const launcher = `/nix/store/${"a".repeat(32)}-omp-scoped/bin/omp-scoped`;
    const socket = "/run/user/1000/fleetix-agent-proxy/paperclip-omp.sock";
    const base = {
      HOME: ancestor,
      CANICODE_OMP_SCOPED_LAUNCHER: launcher,
      CANICODE_OMP_SCOPED_ROOT: owned,
    };
    for (const [hostEnvironment, expected] of [
      [base, { root: owned, readOnlyRoot: undefined }],
      [
        { ...base, CANICODE_OMP_SCOPED_READ_ONLY_ROOT: ancestor },
        { root: owned, readOnlyRoot: ancestor },
      ],
      [
        { ...base, CANICODE_OMP_SCOPED_READ_ONLY_ROOT: owned },
        { root: owned, readOnlyRoot: owned },
      ],
      [{ ...base, CANICODE_OMP_SCOPED_READ_ONLY_ROOT: sibling }, undefined],
      [{ ...base, CANICODE_OMP_SCOPED_READ_ONLY_ROOT: "/" }, undefined],
      [{ ...base, CANICODE_OMP_SCOPED_READ_ONLY_ROOT: "relative" }, undefined],
    ] as const) {
      const adapter = yield* makeOhMyPiAdapterV2({
        instanceId: ProviderInstanceId.make("ohmypi"),
        settings: yield* decodeSettings({}),
        environment: base,
        hostEnvironment,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.UserId, 1000),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          realPath: (path) =>
            path === socket || path === launcher ? Effect.succeed(path) : fs.realPath(path),
          stat: (path) => {
            if (path === socket)
              return Effect.succeed({
                ...info,
                type: "Socket" as const,
                uid: Option.some(1000),
                mode: 0o600,
              });
            if (path === launcher)
              return Effect.succeed({ ...info, type: "File" as const, mode: 0o555 });
            return fs.stat(path);
          },
        }),
        Effect.provide(Layer.merge(Layer.mock(AcpRegistryCatalog)({}), providerHost(ancestor))),
      );
      const profile = yield* adapter.scopedProfile;
      if (expected === undefined) {
        expect(profile).toBeUndefined();
      } else {
        expect(profile?.root).toBe(expected.root);
        expect(profile?.readOnlyRoot).toBe(expected.readOnlyRoot);
      }
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
      ),
    ),
  ),
);

it.live("keeps scoped writes independent of reviewer grants, sockets and worktree pools", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const info = yield* fs.stat(home);
    const uid = Option.getOrThrow(info.uid);
    const launcher = `/nix/store/${"a".repeat(32)}-omp-scoped/bin/omp-scoped`;
    const socket = `/run/user/${uid}/fleetix-agent-proxy/paperclip-omp.sock`;
    const reviewerSocket = `/run/user/${uid}/fleetix-agent-proxy/astra-reviewer.sock`;
    const socketInfo = { ...info, type: "Socket" as const, mode: 0o600 };
    let reviewerInfo: FileSystem.File.Info | undefined = socketInfo;
    const root = `${home}/owned`;
    const pool = `${home}/worktrees`;
    yield* fs.makeDirectory(root);
    yield* fs.makeDirectory(pool, { mode: 0o700 });
    yield* fs.symlink(pool, `${home}/alias`);
    const settings = yield* decodeSettings({});
    const instanceId = ProviderInstanceId.make("ohmypi");
    const make = (path: string, grants?: string, instance = instanceId) =>
      makeOhMyPiAdapterV2({
        instanceId: instance,
        settings,
        environment: { HOME: home, CANICODE_OMP_WORKTREE_ROOT: pool },
        hostEnvironment: {
          HOME: home,
          CANICODE_OMP_SCOPED_LAUNCHER: launcher,
          CANICODE_OMP_SCOPED_ROOT: root,
          CANICODE_OMP_WORKTREE_ROOT: path,
          CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS: grants,
        },
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.UserId, uid),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          realPath: (p) =>
            [socket, reviewerSocket, launcher, `${home}/foreign`].includes(p)
              ? Effect.succeed(p)
              : fs.realPath(p),
          stat: (p) => {
            if (p === socket) return Effect.succeed(socketInfo);
            if (p === reviewerSocket)
              return reviewerInfo ? Effect.succeed(reviewerInfo) : fs.stat(`${home}/missing`);
            if (p === launcher)
              return Effect.succeed({ ...info, type: "File" as const, mode: 0o555 });
            if (p === `${home}/foreign`)
              return Effect.succeed({ ...info, uid: Option.some(uid + 1), mode: 0o700 });
            return fs.stat(p);
          },
        }),
        Effect.provide(Layer.merge(Layer.mock(AcpRegistryCatalog)({}), providerHost(home))),
      );
    const resolve = (path: string, grants?: string) =>
      Effect.flatMap(make(path, grants), (adapter) => adapter.scopedProfile);
    const grants = "low,medium,high,xhigh";
    const other = yield* make(pool, grants, ProviderInstanceId.make("other-omp"));
    expect(yield* other.scopedProfile).toBeUndefined();
    expect(yield* resolve(pool, grants)).toMatchObject({
      model: "openai-codex/gpt-6.3-astra",
      efforts: ["medium", "high", "xhigh"],
      reviewerEfforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
    });
    for (const invalid of [
      "",
      "low",
      "high,",
      "high, high",
      "high,high",
      "high,max",
      "high,persistent",
    ]) {
      expect(yield* resolve(pool, invalid)).toMatchObject({ readOnlyDisabled: true });
    }
    const threadId = ThreadId.make("scoped");
    const model = "openai-codex/gpt-6.3-astra";
    const launches: Array<readonly Word[]> = [];
    const adapter = yield* make(pool, "low,high").pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") launches.push([command.command, ...command.args]);
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          );
        }),
      ),
    );
    const launch = (effort: string, writable = false) =>
      adapter
        .openSession({
          providerSessionId: ProviderSessionId.make("scoped-omp"),
          threadId,
          modelSelection: { instanceId, model, options: [{ id: "thinking", value: effort }] },
          runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: root,
            disableNativeSubagents: true,
            requireExactModelSelection: true,
            isolatedDelegation: {
              version: 1,
              threadId,
              projectId: "project",
              instanceId,
              cwd: root,
              directoryId: "1:2",
              model,
              effort,
              launcher,
              interactionMode: "default",
              scope: { role: "leaf", mounts: writable ? [{ path: "src", identity: "3:4" }] : [] },
            },
          }),
        })
        .pipe(Effect.flip);
    yield* launch("low");
    yield* launch("low", true);
    yield* launch("medium");
    for (const invalid of [
      { ...socketInfo, mode: 0o660 },
      { ...socketInfo, uid: Option.some(uid + 1) },
      info,
      undefined,
    ]) {
      reviewerInfo = invalid;
      expect(yield* adapter.scopedProfile).toMatchObject({ readOnlyDisabled: true });
      yield* launch("high");
    }
    yield* launch("medium", true);
    expect(launches).toEqual([
      [launcher, root, "1:2", "low", "reviewer", "-"],
      [launcher, root, "1:2", "medium", "leaf", "-", "src", "3:4"],
    ]);
    expect(yield* resolve(pool)).toMatchObject({ root, worktreeRoot: pool });
    for (const invalid of ["/tmp", `${home}/alias`, `${home}/missing`, `${home}/foreign`]) {
      expect(yield* resolve(invalid)).toMatchObject({ root, readOnlyDisabled: true });
    }
    for (const mode of [0o755, 0o777]) {
      yield* fs.chmod(pool, mode);
      expect(yield* resolve(pool)).toMatchObject({ root, readOnlyDisabled: true });
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
      ),
    ),
  ),
);

it.live(
  "never falls back to interactive OMP for a missing or instance-supplied read-only launcher",
  () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const instanceId = ProviderInstanceId.make("ohmypi");
      const threadId = ThreadId.make("isolated");
      const model = "antigravity/gemini-4-neon";
      const launcher = `/nix/store/${"a".repeat(32)}-omp-read-only/bin/omp-read-only`;
      const adapter = yield* makeOhMyPiAdapterV2({
        instanceId,
        settings: yield* decodeSettings({}),
        environment: {
          HOME: cwd,
          CANICODE_OMP_READ_ONLY_LAUNCHER: launcher,
          CANICODE_OMP_READ_ONLY_ROOT: cwd,
          CANICODE_OMP_SCOPED_LAUNCHER: `/nix/store/${"a".repeat(32)}-omp-scoped/bin/omp-scoped`,
          CANICODE_OMP_SCOPED_ROOT: cwd,
        },
        hostEnvironment: { HOME: cwd },
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(Effect.provide(Layer.merge(Layer.mock(AcpRegistryCatalog)({}), providerHost(cwd))));
      expect(yield* adapter.readOnlyProfile).toBeUndefined();
      expect(yield* adapter.scopedProfile).toBeUndefined();
      const error = yield* Effect.flip(
        adapter.openSession({
          providerSessionId: ProviderSessionId.make("isolated-omp"),
          threadId,
          modelSelection: { instanceId, model, options: [{ id: "thinking", value: "high" }] },
          runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd,
            disableNativeSubagents: true,
            requireExactModelSelection: true,
            isolatedDelegation: {
              version: 1,
              threadId,
              projectId: "project",
              instanceId,
              cwd,
              directoryId: "1:2",
              model,
              effort: "high",
              launcher,
              interactionMode: "default",
            },
          }),
        }),
      );
      expect(JSON.stringify(error)).toContain(
        "Isolated delegation requires a fresh, isolated provider launch",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
        ),
      ),
    ),
);

it.live("refuses Paperclip launches without an isolated launcher or a signed scope", () =>
  Effect.gen(function* () {
    const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const instanceId = ProviderInstanceId.make("ohmypi");
    const sandbox = {
      permissions: "read_only" as const,
      authId: "305731b7-89ea-41fc-9ff2-b2f4d3287746",
    };
    const launcher = `/nix/store/${"a".repeat(32)}-paperclip-omp/bin/paperclip-omp`;
    for (const [paperclipSandbox, environment] of [
      [sandbox, {}],
      [sandbox, { CANICODE_PAPERCLIP_SANDBOX: "/tmp/paperclip-omp" }],
      [null, { CANICODE_PAPERCLIP_SANDBOX: launcher }],
      [sandbox, { CANICODE_PAPERCLIP_SANDBOX: launcher, CANICODE_POLICY_PACK: "pack" }],
    ] as const) {
      const adapter = yield* makeOhMyPiAdapterV2({
        instanceId,
        settings: yield* decodeSettings({}),
        environment: { HOME: cwd, ...environment },
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(Effect.provide(Layer.merge(Layer.mock(AcpRegistryCatalog)({}), providerHost(cwd))));
      const error = yield* Effect.flip(
        adapter.openSession({
          providerSessionId: ProviderSessionId.make("omp-paperclip"),
          threadId: ThreadId.make("omp-paperclip"),
          modelSelection: { instanceId, model: "openai-codex/gpt-6.3-astra" },
          runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd,
            disableNativeSubagents: true,
            requireExactModelSelection: true,
            paperclipSandbox,
          }),
        }),
      );
      expect(JSON.stringify(error)).toContain(
        "Paperclip requires a fresh, isolated provider launch",
      );
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
      ),
    ),
  ),
);

it.live.each(["linux", "win32"] as const)(
  "applies verified borrowed env before private overlays on %s",
  (platform) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const providerRoot = yield* fs.makeTempDirectoryScoped();
      const agent = yield* path.fromFileUrl(
        new URL("../../../../apps/server/scripts/acp-mock-agent.ts", import.meta.url),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const instanceId = ProviderInstanceId.make("omp-workspace");
      const threadId = ThreadId.make("omp-workspace");
      const windows = platform === "win32";
      const home = path.join(cwd, "home");
      const environment = {
        PATH: "/host/tools",
        WORKSPACE_REMOVE: "inherited",
        [windows ? "UserProfile" : "HOME"]: home,
        INSTANCE_SETTING: "instance",
      };
      const stopDir = path.join(cwd, "stop");
      const extensionPath = path.join(cwd, "stop.mjs");
      const configPath = path.join(cwd, "auto-compaction-off.yml");
      const workspaceConfigPath = path.join(cwd, "workspace.yml");
      const commands: Array<Parameters<typeof spawner.spawn>[0]> = [];
      const observedSpawner = ChildProcessSpawner.make((command) => {
        commands.push(command);
        return spawner.spawn(command);
      });
      const layers = Layer.mergeAll(
        providerHost(cwd),
        Layer.mock(AcpRegistryCatalog)({
          resolve: (settings, cwd, env) => {
            expect(settings.source).toBe("local");
            expect(env?.PATH).toBe("/host/tools");
            return Effect.succeed({
              distribution: "local",
              spawn: { command: process.execPath, args: [agent], cwd, env: { ...env } },
            });
          },
        }),
        Layer.mock(WorkspaceEnvironmentService)({
          resolveWithVerifiedBorrow: ({ cwd, baselineGeneration, providerRoot }) =>
            Effect.succeed({
              cwd,
              baselineGeneration,
              status: "ready",
              source: "borrowed-provider",
              providerRoot,
              generation: "workspace",
              rcPath: path.join(cwd, ".envrc"),
              resolvedAtMs: 0,
              delta: {
                PATH: "/workspace/tools",
                WORKSPACE_REMOVE: null,
                INSTANCE_SETTING: "workspace",
                [windows ? "agy_turn_timeout_min" : "AGY_TURN_TIMEOUT_MIN"]: "20",
                AGY_INACTIVITY_TIMEOUT_MIN: "8",
                [windows ? "pi_config_files" : "PI_CONFIG_FILES"]: workspaceConfigPath,
                [windows ? "home" : "HOME"]: path.join(cwd, "workspace-home"),
                [windows ? "pi_coding_agent_dir" : "PI_CODING_AGENT_DIR"]: path.join(
                  cwd,
                  "wrong-agent",
                ),
                [windows ? "omp_profile" : "OMP_PROFILE"]: "workspace-profile",
                [windows ? "pi_profile" : "PI_PROFILE"]: "workspace-pi-profile",
                [T3_OMP_STOP_DIR_ENV]: "workspace-stop",
                T3_ACP_MCP_AUTHORIZATION: "workspace-spoof",
              },
            }),
        }),
      );
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* mcp.set({
        environmentId: EnvironmentId.make("test"),
        threadId,
        providerInstanceId: instanceId,
        providerSessionId: "omp-mcp",
        endpoint: "http://127.0.0.1:43126/mcp",
        authorizationHeader: "Bearer bridge-token",
        browserToolsAvailable: false,
      });
      const adapter = yield* makeOhMyPiAdapterV2({
        instanceId,
        settings: yield* decodeSettings({}),
        environment,
        instanceEnv: { INSTANCE_SETTING: "instance" },
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        stopExtension: { stopDir, extensionPath },
        autoCompactionOff: { configPath, platform },
      }).pipe(
        Effect.provide(layers),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
      );
      yield* adapter.openSession({
        providerSessionId: ProviderSessionId.make("omp-workspace"),
        threadId,
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
          workspaceProviderRoot: providerRoot,
        }),
      });
      const child = commands.find(
        (command) => command._tag === "StandardCommand" && command.args.includes(agent),
      );
      if (child?._tag !== "StandardCommand") return yield* Effect.die("omp did not spawn");
      expect(child.options.extendEnv).toBe(false);
      expect(child.options.env).toMatchObject({
        PATH: "/workspace/tools",
        INSTANCE_SETTING: "instance",
        AGY_TURN_TIMEOUT_MIN: "0",
        AGY_INACTIVITY_TIMEOUT_MIN: "8",
        [T3_OMP_STOP_DIR_ENV]: stopDir,
        PI_CONFIG_FILES: `${workspaceConfigPath}${windows ? ";" : ":"}${configPath}`,
        [windows ? "USERPROFILE" : "HOME"]: home,
        T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-token",
        T3CODE_THREAD_ID: threadId,
      });
      expect(child.options.env).not.toHaveProperty("WORKSPACE_REMOVE");
      expect(child.options.env).not.toHaveProperty("agy_turn_timeout_min");
      expect(child.options.env).not.toHaveProperty("pi_config_files");
      expect(child.options.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
      expect(child.options.env).not.toHaveProperty("pi_coding_agent_dir");
      expect(child.options.env).not.toHaveProperty("OMP_PROFILE");
      expect(child.options.env).not.toHaveProperty("omp_profile");
      expect(child.options.env).not.toHaveProperty("PI_PROFILE");
      expect(child.options.env).not.toHaveProperty("pi_profile");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
        ),
      ),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "uses live unwound host env for executable lookup, agentDir, and non-ready launch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const cwd = path.join(root, "workspace");
      const hostHome = path.join(root, "host-home");
      const appDir = "/tmp/.mount_omp";
      yield* fs.makeDirectory(cwd);
      yield* fs.makeDirectory(hostHome);
      const agent = yield* path.fromFileUrl(
        new URL("../../../../apps/server/scripts/acp-mock-agent.ts", import.meta.url),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const commands: Array<Parameters<typeof spawner.spawn>[0]> = [];
      const observedSpawner = ChildProcessSpawner.make((command) => {
        commands.push(command);
        return spawner.spawn(command);
      });
      const lookupEnvs: NodeJS.ProcessEnv[] = [];
      const liveHostEnvironment: NodeJS.ProcessEnv = {
        HOME: path.join(root, "direnv-home"),
        PI_CODING_AGENT_DIR: path.join(root, "direnv-agent"),
        VIRTUAL_ENV: path.join(root, "direnv-venv"),
        APPIMAGE: "/opt/omp.AppImage",
        APPDIR: appDir,
        PATH: `/nix/direnv:${appDir}/usr/bin:/usr/bin`,
        LD_LIBRARY_PATH: `${appDir}/usr/lib:/usr/lib`,
        DIRENV_DIFF: NodeZlib.deflateSync(
          JSON.stringify({
            p: {
              HOME: hostHome,
              PATH: `${appDir}/usr/bin:/usr/bin`,
              LD_LIBRARY_PATH: `${appDir}/usr/lib:/usr/lib`,
            },
            n: {
              HOME: path.join(root, "direnv-home"),
              PI_CODING_AGENT_DIR: path.join(root, "direnv-agent"),
              VIRTUAL_ENV: path.join(root, "direnv-venv"),
              PATH: `/nix/direnv:${appDir}/usr/bin:/usr/bin`,
              LD_LIBRARY_PATH: `${appDir}/usr/lib:/usr/lib`,
            },
          }),
        ).toString("base64url"),
      };
      const layers = Layer.mergeAll(
        providerHost(cwd, root),
        Layer.mock(AcpRegistryCatalog)({
          resolve: (_settings, resolveCwd, env) => {
            lookupEnvs.push({ ...env });
            return Effect.succeed({
              distribution: "local",
              spawn: { command: process.execPath, args: [agent], cwd: resolveCwd, env: { ...env } },
            });
          },
        }),
        Layer.mock(WorkspaceEnvironmentService)({
          resolve: ({ cwd: probeCwd, baselineGeneration }) =>
            Effect.succeed({ status: "absent", cwd: probeCwd, baselineGeneration }),
        }),
      );
      const instanceId = ProviderInstanceId.make("omp-unwound");
      const threadId = ThreadId.make("omp-unwound");
      const adapter = yield* makeOhMyPiAdapterV2({
        instanceId,
        settings: yield* decodeSettings({}),
        environment: { ...liveHostEnvironment, INSTANCE_ONLY: "1" },
        hostEnvironment: liveHostEnvironment,
        instanceEnv: { INSTANCE_ONLY: "1" },
        selfInvocation: { command: process.execPath, entrypoint: undefined },
      }).pipe(
        Effect.provide(layers),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
      );
      // Simulate a host PATH refresh after adapter creation.
      liveHostEnvironment.PATH = `/host/refreshed:/nix/direnv:${appDir}/usr/bin:/usr/bin`;
      yield* adapter.openSession({
        providerSessionId: ProviderSessionId.make("omp-unwound"),
        threadId,
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        }),
      });
      expect(lookupEnvs).toHaveLength(1);
      expect(lookupEnvs[0]).toMatchObject({
        HOME: hostHome,
        PATH: "/host/refreshed:/usr/bin",
        LD_LIBRARY_PATH: "/usr/lib",
        INSTANCE_ONLY: "1",
      });
      expect(lookupEnvs[0]).not.toHaveProperty("VIRTUAL_ENV");
      expect(lookupEnvs[0]).not.toHaveProperty("APPDIR");
      const child = commands.find(
        (command) => command._tag === "StandardCommand" && command.args.includes(agent),
      );
      if (child?._tag !== "StandardCommand") return yield* Effect.die("omp did not spawn");
      expect(child.options.env).toMatchObject({
        HOME: hostHome,
        AGY_TURN_TIMEOUT_MIN: "0",
        PATH: "/host/refreshed:/usr/bin",
        LD_LIBRARY_PATH: "/usr/lib",
        INSTANCE_ONLY: "1",
      });
      expect(child.options.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
      expect(child.options.env).not.toHaveProperty("VIRTUAL_ENV");
      expect(child.options.env).not.toHaveProperty("APPDIR");
      expect(child.options.env).not.toHaveProperty("APPIMAGE");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
        ),
      ),
    ),
);
