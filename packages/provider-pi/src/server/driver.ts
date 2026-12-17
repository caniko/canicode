// User-wide ~/.pi/agent state makes continuation identity use default instance grouping.
import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { PiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolvePhysicalDirectorySnapshot } from "@t3tools/shared/shell";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { applyPiPinnedProfile, piUsageReader, resolvePiPinnedProfile } from "./usage.ts";
import { makePiTextGeneration } from "./textGeneration.ts";
import { makeWorkspaceResolver } from "@t3tools/provider-core/server/textGenerationOperations";
import { PiAdapterV2Driver, type PiAdapterV2DriverEnv } from "./adapter.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  mergeProviderInstanceEnvironment,
  providerInstanceEnvironmentOverrides,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  WorkspaceEnvironmentService,
  composeWorkspaceConsumerEnv,
  workspaceBaselineFingerprint,
  type WorkspaceEnvironmentDelta,
} from "@t3tools/provider-core/server/workspaceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const DRIVER_KIND = ProviderDriverKind.make("pi");
const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@earendil-works/pi-coding-agent",
  mise: { tool: "pi" },
  nativeUpdate: { args: ["update", "--self"] },
});

export type PiDriverEnv =
  | PiAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const PiDriver: ProviderDriver<PiSettings, PiDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const hostEnvironment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const driverWorkspaceEnvService = Option.getOrUndefined(
      yield* Effect.serviceOption(WorkspaceEnvironmentService),
    );
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "pi-status-probe");
    const mergedEnv = yield* mergeProviderInstanceEnvironment(environment, hostEnvironment);
    const instanceEnv = providerInstanceEnvironmentOverrides(environment, mergedEnv, platform);
    const unwoundHostEnv = () =>
      composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: hostEnvironment,
        isWindows,
        delta: {},
        ...(instanceEnv === undefined ? {} : { instanceEnv }),
      }).env;
    const pinnedProfile = resolvePiPinnedProfile(unwoundHostEnv(), pathService, {
      platform,
    });
    const hostProfileEnv = () => {
      const env = unwoundHostEnv();
      applyPiPinnedProfile(env, pinnedProfile, isWindows);
      return env;
    };
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies PiSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      Effect.suspend(() =>
        resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
          binaryPath: effectiveConfig.binaryPath,
          env: hostProfileEnv(),
          extendEnv: false,
          npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const orchestrationAdapter = yield* PiAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makePiTextGeneration(
      effectiveConfig,
      hostProfileEnv,
      host.compatibility,
      makeWorkspaceResolver({
        fileSystem,
        path: pathService,
        hostEnvironment,
        isWindows,
        service: driverWorkspaceEnvService,
        managed: Effect.sync(() => host.settings.managedRuntimeModeCeiling !== undefined),
        compose: (delta, baseEnv) => {
          const env = composeWorkspaceConsumerEnv({
            kind: "provider",
            baseEnv,
            isWindows,
            delta,
            ...(instanceEnv === undefined ? {} : { instanceEnv }),
          }).env;
          applyPiPinnedProfile(env, pinnedProfile, isWindows);
          return env;
        },
      }),
    );

    const checkProvider = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          Effect.suspend(() =>
            checkPiProviderStatus(effectiveConfig, hostProfileEnv(), probeCwd, host.compatibility),
          ),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    const MAX_LAST_WORKSPACE_ENV_STATES = 64;
    const lastWorkspaceSnapshotEnvState = new Map<string, string>();
    const rememberWorkspaceEnvState = (workspaceCwd: string, stateKey: string) => {
      lastWorkspaceSnapshotEnvState.delete(workspaceCwd);
      lastWorkspaceSnapshotEnvState.set(workspaceCwd, stateKey);
      if (lastWorkspaceSnapshotEnvState.size > MAX_LAST_WORKSPACE_ENV_STATES) {
        const oldest = lastWorkspaceSnapshotEnvState.keys().next();
        if (!oldest.done) lastWorkspaceSnapshotEnvState.delete(oldest.value);
      }
    };
    const resolveComposerWorkspaceState = Effect.fnUntraced(function* (
      workspaceCwd: string,
      mode: "staleCheck" | "scan" = "scan",
    ) {
      const capturedHostEnv: NodeJS.ProcessEnv = { ...hostEnvironment };
      const baselineGeneration = workspaceBaselineFingerprint(capturedHostEnv, isWindows);
      // R63 + R68: Bound physical snapshot resolution (path + POSIX dev:ino) with a 1 s deadline
      // so stalled mounts fail fast and same-path directory replacements invalidate cached rows.
      const maybeResolvedSnapshot = yield* resolvePhysicalDirectorySnapshot(
        workspaceCwd,
        isWindows,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
        Effect.timeoutOption("1000 millis"),
      );
      if (Option.isNone(maybeResolvedSnapshot)) {
        return { timedOut: true as const };
      }
      const resolvedCwd = maybeResolvedSnapshot.value?.physical ?? workspaceCwd;
      const resolvedIdentity = maybeResolvedSnapshot.value?.identity ?? "missing";
      // S370: Honor managed runtime ceiling just like PiAdapterV2; never apply workspace direnv
      // when an administrator locks the runtime mode.
      const managedLocked = host.settings.managedRuntimeModeCeiling !== undefined;
      const workspaceEnvService =
        Option.getOrUndefined(yield* Effect.serviceOption(WorkspaceEnvironmentService)) ??
        driverWorkspaceEnvService;
      if (managedLocked || workspaceEnvService === undefined) {
        return {
          timedOut: false as const,
          resolvedCwd,
          capturedHostEnv,
          delta: {} as WorkspaceEnvironmentDelta,
          drifted: false as const,
          stateKey: `${resolvedCwd}\0${resolvedIdentity}\0${baselineGeneration}\0${managedLocked ? "locked" : "none"}`,
        };
      }
      // R65 + R67 + R68: `workspaceEnvironment.ts` bounds every filesystem check at 5s and enforces
      // up to 120s export + 1s SIGKILL grace plus up to 3x10s status checks (~155s worst-case). Give
      // full scans 160s headroom so healthy near-120s cold exports with status verification never
      // trip prematurely; `staleCheck` uses 5s and signals `direnvPending` to join any cold export.
      const direnvTimeout = mode === "staleCheck" ? "5 seconds" : "160 seconds";
      const maybeResolution = yield* workspaceEnvService
        .resolve({
          cwd: resolvedCwd,
          baselineGeneration,
        })
        .pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.timeoutOption(direnvTimeout),
        );
      if (Option.isNone(maybeResolution)) {
        if (mode === "staleCheck") {
          return { timedOut: false as const, direnvPending: true as const };
        }
        return { timedOut: true as const };
      }
      const resolution = maybeResolution.value;
      if (resolution?.status === "error" && resolution.cancelled) {
        if (mode === "staleCheck") return { timedOut: true as const };
        return { timedOut: true as const, cancelled: resolution.reason };
      }
      // R56 + R63 + R68: Re-resolve the physical directory snapshot (path + POSIX dev:ino) under a
      // bounded deadline AFTER awaiting direnv so symlink retargets AND same-path directory swaps
      // are detected as drifted without hanging.
      const maybePostResolvedSnapshot = yield* resolvePhysicalDirectorySnapshot(
        workspaceCwd,
        isWindows,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
        Effect.timeoutOption("1000 millis"),
      );
      if (Option.isNone(maybePostResolvedSnapshot)) {
        return { timedOut: true as const };
      }
      const postResolvedCwd = maybePostResolvedSnapshot.value?.physical ?? workspaceCwd;
      const postResolvedIdentity = maybePostResolvedSnapshot.value?.identity ?? "missing";
      if (postResolvedCwd !== resolvedCwd || postResolvedIdentity !== resolvedIdentity) {
        return {
          timedOut: false as const,
          resolvedCwd: postResolvedCwd,
          capturedHostEnv,
          delta: {} as WorkspaceEnvironmentDelta,
          drifted: true as const,
          stateKey: `${postResolvedCwd}\0${postResolvedIdentity}\0${baselineGeneration}\0retargeted`,
        };
      }
      if (resolution === undefined) {
        return {
          timedOut: false as const,
          resolvedCwd,
          capturedHostEnv,
          delta: {} as WorkspaceEnvironmentDelta,
          drifted: false as const,
          stateKey: `${resolvedCwd}\0${resolvedIdentity}\0${baselineGeneration}\0error`,
        };
      }
      return {
        timedOut: false as const,
        resolvedCwd,
        capturedHostEnv,
        delta: resolution.status === "ready" ? resolution.delta : ({} as WorkspaceEnvironmentDelta),
        drifted: false as const,
        stateKey:
          resolution.status === "ready"
            ? `${resolvedCwd}\0${resolvedIdentity}\0${baselineGeneration}\0ready\0${resolution.generation}`
            : `${resolvedCwd}\0${resolvedIdentity}\0${baselineGeneration}\0${resolution.status}`,
      };
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      invalidateCaches: Effect.sync(() => {
        lastWorkspaceSnapshotEnvState.clear();
      }),
      // S378 + R42 + R56: Detect physical cwd, symlink retargeting, worktree creation, or direnv
      // changes against the specific cached row's published provenance (when provided by
      // ProviderRegistry) so two absent worktrees sharing a project-root fallback cannot mask each
      // other's staleness.
      isWorkspaceSnapshotStale: Effect.fn("PiDriver.isWorkspaceSnapshotStale")(function* (
        workspaceCwd: string,
        options?: { readonly publishedProvenanceKey?: string | undefined },
      ) {
        const recorded =
          options !== undefined
            ? options.publishedProvenanceKey
            : lastWorkspaceSnapshotEnvState.get(workspaceCwd);
        if (recorded === undefined) return true;
        const current = yield* resolveComposerWorkspaceState(workspaceCwd, "staleCheck");
        if (current.timedOut) return "timedOut" as const;
        if ("direnvPending" in current && current.direnvPending) return true;
        return current.drifted || current.stateKey !== recorded;
      }),
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.gen(function* () {
              // S370 + R41 + R56 + R63: Probe Pi workspace extensions with the same workspace direnv
              // delta and host-pinned lookup environment that live Pi sessions use, failing fast if
              // physical path resolution times out on a stalled mount.
              let workspaceState = yield* resolveComposerWorkspaceState(workspaceCwd, "scan");
              if (workspaceState.timedOut || "direnvPending" in workspaceState) {
                lastWorkspaceSnapshotEnvState.delete(workspaceCwd);
                return yield* new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail:
                    "cancelled" in workspaceState
                      ? workspaceState.cancelled
                      : "Timed out resolving workspace directory for Pi discovery.",
                });
              }
              if (workspaceState.drifted) {
                workspaceState = yield* resolveComposerWorkspaceState(workspaceCwd, "scan");
                if (workspaceState.timedOut || "direnvPending" in workspaceState) {
                  lastWorkspaceSnapshotEnvState.delete(workspaceCwd);
                  return yield* new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail: "Timed out resolving workspace directory for Pi discovery.",
                  });
                }
              }
              for (let attempt = 0; attempt < 2; attempt += 1) {
                const workspaceEnv = composeWorkspaceConsumerEnv({
                  kind: "provider",
                  baseEnv: workspaceState.capturedHostEnv,
                  isWindows,
                  delta: workspaceState.delta,
                  ...(instanceEnv === undefined ? {} : { instanceEnv }),
                }).env;
                applyPiPinnedProfile(workspaceEnv, pinnedProfile, isWindows);
                const capturedHostLookupEnv = composeWorkspaceConsumerEnv({
                  kind: "provider",
                  baseEnv: workspaceState.capturedHostEnv,
                  isWindows,
                  delta: {},
                  ...(instanceEnv === undefined ? {} : { instanceEnv }),
                }).env;
                applyPiPinnedProfile(capturedHostLookupEnv, pinnedProfile, isWindows);
                const discovered = yield* discoverPiCommandsForCwd(
                  effectiveConfig,
                  workspaceEnv,
                  workspaceState.resolvedCwd,
                  capturedHostLookupEnv,
                );
                const postState = yield* resolveComposerWorkspaceState(workspaceCwd, "scan");
                if (postState.timedOut || "direnvPending" in postState) {
                  lastWorkspaceSnapshotEnvState.delete(workspaceCwd);
                  const machineSnapshot = yield* snapshot.getSnapshot;
                  return {
                    ...machineSnapshot,
                    ...discovered,
                    slashCommandsPending: true,
                    discardStale: true,
                  };
                }
                if (
                  !workspaceState.drifted &&
                  !postState.drifted &&
                  postState.stateKey === workspaceState.stateKey
                ) {
                  const publishedStateKey = workspaceState.stateKey;
                  const machineSnapshot = yield* snapshot.getSnapshot;
                  return {
                    ...machineSnapshot,
                    ...discovered,
                    slashCommandsPending: false,
                    workspaceProvenanceKey: publishedStateKey,
                    // S378: Record the workspace env state ONLY when ProviderRegistry publishes this
                    // snapshot so a discarded scan never marks an older retained snapshot as fresh.
                    onPublish: () => {
                      rememberWorkspaceEnvState(workspaceCwd, publishedStateKey);
                    },
                  };
                }
                if (attempt === 1) {
                  lastWorkspaceSnapshotEnvState.delete(workspaceCwd);
                  const machineSnapshot = yield* snapshot.getSnapshot;
                  return {
                    ...machineSnapshot,
                    ...discovered,
                    slashCommandsPending: true,
                    discardStale: true,
                  };
                }
                workspaceState = postState;
              }
              return yield* snapshot.getSnapshot;
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail: "Failed to discover Pi workspace commands.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
