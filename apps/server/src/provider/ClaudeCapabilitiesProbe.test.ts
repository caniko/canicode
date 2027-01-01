// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { WorkspaceEnvironmentService } from "@t3tools/provider-core/server/workspaceEnvironment";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import * as ServerConfig from "../config.ts";
import { ClaudeAgentSdkQueryRunner } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ClaudeDriver } from "./Drivers/ClaudeDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect(
  "checks approval after Claude executable lookup, before starting SDK model discovery",
  () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const settings = yield* decodeClaudeSettings({ binaryPath: "claude" });
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
        throw new Error("Unapproved probe reached the SDK");
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
      let approved = true;
      const failure = yield* probeClaudeCapabilities(
        settings,
        {},
        cwd,
        "models",
        {},
        [],
        undefined,
        Effect.sync(() => approved),
      ).pipe(
        Effect.provideService(SpawnExecutableResolution, () => {
          approved = false;
          return "/opt/bin/claude";
        }),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.flip,
      );
      assert.strictEqual(failure._tag, "ClaudeCapabilitiesProbeSdkError");
      if (failure._tag === "ClaudeCapabilitiesProbeSdkError") {
        assert.include(String(failure.cause), "Workspace changed before Claude model discovery");
      }
      assert.strictEqual(query.mock.calls.length, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () => Promise.reject(new Error("probe timed out")),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "discards ClaudeDriver workspace snapshots on mid-probe --settings edits and late route invalidation during post-probe direnv resolution",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-driver-provenance-",
      });
      const settingsFile = path.join(workspace, "custom-settings.json");
      yield* fileSystem.writeFileString(
        settingsFile,
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway-a.example" } }),
      );

      let onInitQuery: (() => Promise<void>) | undefined;
      let initModels: ReadonlyArray<{
        readonly value: string;
        readonly displayName: string;
        readonly description: string;
      }> = [
        {
          value: "claude-sonnet-4-6",
          displayName: "Sonnet 4.6",
          description: "",
        },
      ];
      let queryCallCount = 0;
      const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: async () => {
              queryCallCount += 1;
              await onInitQuery?.();
              return {
                commands: [{ name: "plan", description: "Plan", argumentHint: "" }],
                models: initModels,
                account: { apiProvider: "firstParty", tokenSource: "ANTHROPIC_AUTH_TOKEN" },
              };
            },
            close: () => undefined,
          }) as unknown as ReturnType<typeof ClaudeSdk.query>,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));

      const resolveCount = yield* Ref.make(0);
      const blockResolveAt = yield* Ref.make<number | undefined>(undefined);
      let onResolve: ((count: number) => Promise<void>) | undefined;
      const blockedEntered = yield* Deferred.make<void>();
      const blockedRelease = yield* Deferred.make<void>();
      const mockWorkspaceEnv = Layer.mock(WorkspaceEnvironmentService)({
        resolve: ({ cwd, baselineGeneration }) =>
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(resolveCount, (n) => n + 1);
            const hook = onResolve;
            if (hook) yield* Effect.promise(() => hook(count));
            const target = yield* Ref.get(blockResolveAt);
            if (target !== undefined && count === target) {
              yield* Deferred.succeed(blockedEntered, undefined);
              yield* Deferred.await(blockedRelease);
            }
            return {
              status: "ready" as const,
              cwd,
              baselineGeneration,
              rcPath: path.join(cwd, ".envrc"),
              source: "approved-local" as const,
              delta: {},
              generation: "gen-1",
              resolvedAtMs: 0,
            };
          }),
        invalidate: () => Effect.void,
      });

      const mockSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(999_999_999),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Stream.runDrain(Stream.empty) as never,
            stdout: Stream.succeed(new TextEncoder().encode("2.1.100 (Claude Code)\n")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Stream.runDrain(Stream.empty) as never,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      const driverLayer = Layer.mergeAll(
        TestProviderHost.layer({
          cwd: workspace,
          settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
          runBackgroundWork: false,
        }),
        ServerConfig.layerTest(workspace, { prefix: "t3-claude-driver-r42-" }),
        IdAllocator.layer,
        ProviderInstallationGate.layer,
        ProviderLatestVersions.layer,
        ModelManifest.layerTest,
        ResetCreditCoordinator.layerTest,
        McpProviderSessions.layer,
        Layer.mock(ClaudeAgentSdkQueryRunner)({}),
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ version: "2.1.100" })),
            ),
          ),
        ),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mockSpawner),
        mockWorkspaceEnv,
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-driver-home-",
      });
      const instance = yield* ClaudeDriver.create({
        instanceId: ProviderInstanceId.make("claude-r42-test"),
        displayName: "Claude R42",
        accentColor: undefined,
        environment: [],
        enabled: true,
        config: yield* decodeClaudeSettings({
          // A real executable keeps this provenance test independent of the host PATH.
          binaryPath: process.execPath,
          homePath: claudeHome,
          launchArgs: "--settings ./custom-settings.json",
        }),
      }).pipe(Effect.provide(driverLayer));

      // Case 1 (Finding 2): Mid-probe edit to workspace-relative `--settings` discards stale result.
      onInitQuery = async () => {
        await NodeFSP.writeFile(
          settingsFile,
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway-b.example" } }),
          "utf8",
        );
      };
      const editedSnapshot = yield* instance.snapshotForCwd!(workspace);
      assert.isTrue(editedSnapshot.discardStale);

      // Case 2 (Finding 1): `invalidateCaches` while post-probe direnv resolution is blocked
      // must still be observed (routeGeneration sampled AFTER awaited cwd/direnv/settings I/O).
      onInitQuery = undefined;
      yield* Ref.set(resolveCount, 0);
      yield* Ref.set(blockResolveAt, 2);
      const pendingScan = yield* instance.snapshotForCwd!(workspace).pipe(Effect.forkChild);
      yield* Deferred.await(blockedEntered);
      yield* instance.invalidateCaches!;
      yield* Deferred.succeed(blockedRelease, undefined);
      const invalidatedSnapshot = yield* Fiber.join(pendingScan);
      assert.isTrue(invalidatedSnapshot.discardStale);

      // Case 3 (R43 Finding 3): Unreadable custom-home settings make provenance unverifiable
      // (`resolveClaudeModelSettingsKey` returns `undefined`); the composer result must stay
      // pending with no provenance key or fresh stamp.
      yield* Ref.set(blockResolveAt, undefined);
      yield* fileSystem.writeFileString(path.join(claudeHome, "settings.json"), "{invalid json");
      const unverifiableSnapshot = yield* instance.snapshotForCwd!(workspace);
      assert.isUndefined(unverifiableSnapshot.discardStale);
      assert.isTrue(unverifiableSnapshot.workspaceModelsPending);
      assert.isUndefined(unverifiableSnapshot.workspaceProvenanceKey);
      assert.isUndefined(unverifiableSnapshot.onPublish);
      assert.isTrue(yield* instance.isWorkspaceSnapshotStale!(workspace));

      // Replacing the same path during either settings sample discards the whole catalog.
      yield* fileSystem.remove(path.join(claudeHome, "settings.json"));
      for (const sample of [1, 2]) {
        const replacementWorkspace = path.join(workspace, `replacement-${sample}`);
        yield* fileSystem.makeDirectory(replacementWorkspace);
        yield* fileSystem.writeFileString(
          path.join(replacementWorkspace, "custom-settings.json"),
          "{}",
        );
        yield* Ref.set(resolveCount, 0);
        onResolve = async (count) => {
          if (count !== sample) return;
          await NodeFSP.rename(replacementWorkspace, `${replacementWorkspace}-old`);
          if (path.sep !== "/") return;
          await NodeFSP.mkdir(replacementWorkspace);
          await NodeFSP.writeFile(path.join(replacementWorkspace, "custom-settings.json"), "{}");
        };
        const replacedSnapshot = yield* instance.snapshotForCwd!(replacementWorkspace);
        assert.isTrue(replacedSnapshot.discardStale);
        assert.isUndefined(replacedSnapshot.workspaceProvenanceKey);
        assert.isUndefined(replacedSnapshot.onPublish);
        onResolve = undefined;
      }

      // Case 4 (R44 Finding 1a + R46): Restore valid profile settings, then corrupt the explicit
      // `--settings` file; it must NOT probe default settings or publish default commands/models.
      yield* fileSystem.writeFileString(settingsFile, "{malformed-explicit-settings");
      const callsBeforeMalformed = queryCallCount;
      const malformedLaunchSnapshot = yield* instance.snapshotForCwd!(workspace);
      assert.strictEqual(queryCallCount, callsBeforeMalformed);
      assert.isUndefined(malformedLaunchSnapshot.discardStale);
      assert.isTrue(malformedLaunchSnapshot.workspaceModelsPending);
      assert.isTrue(malformedLaunchSnapshot.slashCommandsPending);
      assert.deepEqual(malformedLaunchSnapshot.workspaceModels, []);
      assert.deepEqual(malformedLaunchSnapshot.slashCommands, []);
      assert.isUndefined(malformedLaunchSnapshot.workspaceProvenanceKey);
      assert.isUndefined(malformedLaunchSnapshot.onPublish);
      assert.isTrue(yield* instance.isWorkspaceSnapshotStale!(workspace));

      // Case 5 (R44 Finding 1b + R46): Delete the explicit `--settings` file; a missing explicit
      // file must also fail closed without probing default configuration.
      yield* fileSystem.remove(settingsFile);
      const callsBeforeMissing = queryCallCount;
      const missingLaunchSnapshot = yield* instance.snapshotForCwd!(workspace);
      assert.strictEqual(queryCallCount, callsBeforeMissing);
      assert.isUndefined(missingLaunchSnapshot.discardStale);
      assert.isTrue(missingLaunchSnapshot.workspaceModelsPending);
      assert.deepEqual(missingLaunchSnapshot.workspaceModels, []);
      assert.deepEqual(missingLaunchSnapshot.slashCommands, []);
      assert.isUndefined(missingLaunchSnapshot.workspaceProvenanceKey);
      assert.isUndefined(missingLaunchSnapshot.onPublish);
      assert.isTrue(yield* instance.isWorkspaceSnapshotStale!(workspace));

      // Case 6 (R45 Finding 4 + R46): Explicit valueless (`--settings`) or blank (`--settings "   "`)
      // `--settings` flags must be treated as invalid (matching ClaudeAdapterV2), without probing.
      for (const [suffix, launchArgs] of [
        ["valueless", "--settings"],
        ["blank", '--settings "   "'],
      ] as const) {
        const invalidFlagInstance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make(`claude-r45-${suffix}`),
          displayName: `Claude R45 ${suffix}`,
          accentColor: undefined,
          environment: [],
          enabled: true,
          config: yield* decodeClaudeSettings({
            binaryPath: "claude",
            homePath: claudeHome,
            launchArgs,
          }),
        }).pipe(Effect.provide(driverLayer));
        const callsBeforeInvalidFlag = queryCallCount;
        const invalidFlagSnapshot = yield* invalidFlagInstance.snapshotForCwd!(workspace);
        assert.strictEqual(queryCallCount, callsBeforeInvalidFlag);
        assert.isUndefined(invalidFlagSnapshot.discardStale);
        assert.isTrue(invalidFlagSnapshot.workspaceModelsPending);
        assert.deepEqual(invalidFlagSnapshot.workspaceModels, []);
        assert.isUndefined(invalidFlagSnapshot.workspaceProvenanceKey);
        assert.isUndefined(invalidFlagSnapshot.onPublish);
        assert.isTrue(yield* invalidFlagInstance.isWorkspaceSnapshotStale!(workspace));
      }

      // Case 7 (R46): Explicit empty model inventory from Claude preserves `workspaceModels: []`
      // (does not fall back to host models), and `workspaceProvenanceKey` is a SHA-256 hex digest
      // that never retains serialized `--settings` values/secrets.
      yield* fileSystem.writeFileString(
        settingsFile,
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "https://gateway-secret.example",
            ANTHROPIC_AUTH_TOKEN: "super-secret-token-value",
          },
        }),
      );
      initModels = [];
      const emptyModelsSnapshot = yield* instance.snapshotForCwd!(workspace);
      assert.deepEqual(emptyModelsSnapshot.workspaceModels, []);
      assert.isUndefined(emptyModelsSnapshot.workspaceModelsPending);
      assert.isString(emptyModelsSnapshot.workspaceProvenanceKey);
      assert.match(emptyModelsSnapshot.workspaceProvenanceKey ?? "", /^[0-9a-f]{64}$/);
      assert.notInclude(
        emptyModelsSnapshot.workspaceProvenanceKey ?? "",
        "super-secret-token-value",
      );
      assert.notInclude(emptyModelsSnapshot.workspaceProvenanceKey ?? "", "gateway-secret.example");

      // Case 8 (R47): Gateway probe returning `models: []` followed by a failed discovery retry
      // must still expose `workspaceModels: []` (never falling back to machine models).
      yield* fileSystem.writeFileString(
        settingsFile,
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "https://gateway-retry.example",
            CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
            CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: "1",
          },
        }),
      );
      let retryAttempt = 0;
      onInitQuery = async () => {
        retryAttempt += 1;
        if (retryAttempt === 2) {
          throw new Error("gateway retry failed");
        }
      };
      initModels = [];
      const failedRetryEmptySnapshot = yield* instance.snapshotForCwd!(workspace);
      assert.isTrue(failedRetryEmptySnapshot.workspaceModelsPending);
      assert.deepEqual(failedRetryEmptySnapshot.workspaceModels, []);

      // Case 9 (R47): Host probe settings A -> B mid-probe retry must NOT cache B under A's digest;
      // restoring A must probe A fresh instead of returning B's cached capabilities/account.
      onInitQuery = undefined;
      const hostSettingsPath = path.join(claudeHome, "settings.json");
      yield* fileSystem.writeFileString(
        hostSettingsPath,
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://host-a.example" } }),
      );
      let mutateAToBOnNextProbe = false;
      let hostProbeCount = 0;
      querySpy.mockImplementation(() => {
        hostProbeCount += 1;
        return {
          initializationResult: async () => {
            if (mutateAToBOnNextProbe) {
              mutateAToBOnNextProbe = false;
              // Mutate host settings A -> B mid-probe so attempt 1 retries under B.
              await NodeFSP.writeFile(
                hostSettingsPath,
                JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://host-b.example" } }),
                "utf8",
              );
            }
            const raw = await NodeFSP.readFile(hostSettingsPath, "utf8");
            const isB = raw.includes("host-b.example");
            return {
              commands: [{ name: "plan", description: "Plan", argumentHint: "" }],
              models: [
                {
                  value: isB ? "host-b-model" : "host-a-model",
                  displayName: isB ? "Host B" : "Host A",
                  description: "",
                },
              ],
              account: {
                apiProvider: "firstParty",
                tokenSource: "ANTHROPIC_AUTH_TOKEN",
                email: isB ? "b@example.com" : "a@example.com",
              },
            };
          },
          getUsage: async () => ({
            rate_limits_available: true,
            rate_limits: {},
          }),
          close: () => undefined,
        } as unknown as ReturnType<typeof ClaudeSdk.query>;
      });
      const hostInstance = yield* ClaudeDriver.create({
        instanceId: ProviderInstanceId.make("claude-r47-host-retry"),
        displayName: "Claude R47 Host Retry",
        accentColor: undefined,
        environment: [],
        enabled: true,
        config: yield* decodeClaudeSettings({
          binaryPath: "claude",
          homePath: claudeHome,
          launchArgs: "",
        }),
      }).pipe(Effect.provide(driverLayer));
      // Settle the initial startup check under A before clearing cache and testing A -> B -> A.
      const initialA = yield* hostInstance.snapshot.refresh;
      assert.strictEqual(initialA.auth.email, "a@example.com");
      yield* hostInstance.invalidateCaches!;
      hostProbeCount = 0;
      mutateAToBOnNextProbe = true;
      const duringSwitch = yield* hostInstance.snapshot.refresh;
      assert.strictEqual(duringSwitch.auth.endpoint, "https://host-b.example");
      assert.strictEqual(duringSwitch.auth.email, "b@example.com");
      assert.strictEqual(hostProbeCount, 2);
      // Restore settings A: next refresh under A must NOT receive cached B capabilities.
      yield* fileSystem.writeFileString(
        hostSettingsPath,
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://host-a.example" } }),
      );
      const afterRestoreA = yield* hostInstance.snapshot.refresh;
      assert.strictEqual(afterRestoreA.auth.endpoint, "https://host-a.example");
      assert.strictEqual(afterRestoreA.auth.email, "a@example.com");
      assert.strictEqual(hostProbeCount, 3);

      // Case 10 (R48): Invalid explicit `--settings` in host probe and usage-only probe must fail
      // closed without launching `ClaudeSdk.query`.
      const missingSettingsPath = path.join(workspace, "does-not-exist-host-settings.json");
      let invalidHostProbeCount = 0;
      querySpy.mockImplementation(() => {
        invalidHostProbeCount += 1;
        return {
          initializationResult: async () => ({ commands: [], models: [] }),
          close: () => undefined,
        } as unknown as ReturnType<typeof ClaudeSdk.query>;
      });
      const invalidHostInstance = yield* ClaudeDriver.create({
        instanceId: ProviderInstanceId.make("claude-r48-invalid-host-settings"),
        displayName: "Claude R48 Invalid Host Settings",
        accentColor: undefined,
        environment: [],
        enabled: true,
        config: yield* decodeClaudeSettings({
          binaryPath: "claude",
          homePath: claudeHome,
          launchArgs: `--settings ${missingSettingsPath}`,
        }),
      }).pipe(Effect.provide(driverLayer));
      const invalidRefresh = yield* invalidHostInstance.snapshot.refresh;
      assert.strictEqual(invalidRefresh.status, "warning");
      assert.strictEqual(invalidRefresh.auth.status, "unknown");
      yield* invalidHostInstance.snapshot.refreshUsage!;
      assert.strictEqual(invalidHostProbeCount, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
