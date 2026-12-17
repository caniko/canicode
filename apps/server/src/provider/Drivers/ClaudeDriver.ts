// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSettings, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  createClaudeAdapterV2,
  resolveClaudeModeAvailability,
  type ClaudeAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import {
  type ClaudeScopedLimitNames,
  claudeUsageResponseToLimits,
  makeClaudeScopedLimitNames,
} from "../claudeUsageLimits.ts";
import * as ClaudeResetCredits from "../claudeResetCredits.ts";
import {
  ClaudeCapabilitiesProbeSdkError,
  checkClaudeProviderStatus,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  resolveClaudeGatewayBackendInfo,
  resolveClaudeProbeAuthIdentity,
  withWindowsClaudeEnvGuards,
  type ClaudeCapabilitiesProbe,
} from "../ClaudeProvider.ts";
import {
  getProviderBackendFingerprint,
  makeManagedServerProvider,
  tagProviderBackendFingerprint,
} from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  resolveClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
} from "../ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../ClaudeCodeModelRoutes.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  CLAUDE_HOST_SESSION_VARIABLES,
  claudeEnvValue,
  claudeUnwoundHomeDirectory,
  hasCwdDependentClaudeConfigDir,
  isClaudeCustomHome,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
  resolveClaudeProfileDir,
  resolveOsAccountHomeDirectory,
  setOrDeleteClaudeEnv,
} from "./ClaudeHome.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  anchorResolvedExecutablePath,
  readBoundedRegularFileDetailed,
  resolvePhysicalDirectoryPath,
  resolvePhysicalDirectorySnapshot,
} from "@t3tools/shared/shell";
import { providerInstanceEnvironmentOverrides } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  WorkspaceEnvironmentService,
  composeWorkspaceConsumerEnv,
  workspaceBaselineFingerprint,
  type WorkspaceEnvironmentDelta,
} from "@t3tools/provider-core/server/workspaceEnvironment";
import {
  DEFAULT_CLAUDE_SETTING_SOURCES,
  hashCanonicalJson,
  readClaudeComposerCatalogSettingsDigest,
  readClaudeLaunchArgSettingsStatus,
  readClaudeSettingsEnvWithStatus,
  resolveClaudeLaunchArgSettingSources,
  type ClaudeSettingSource,
} from "./ClaudeSkills.ts";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CAPABILITIES_PROBE_TTL = Duration.minutes(5);

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const withoutUsage = (capabilities: ClaudeCapabilitiesProbe): ClaudeCapabilitiesProbe => {
  const result = { ...capabilities };
  delete result.usage;
  return result;
};

function usesSavedClaudeOAuth(
  capabilities: ClaudeCapabilitiesProbe,
  env: NodeJS.ProcessEnv,
  launchSettings: ClaudeSdkSettings | undefined,
  isWindows: boolean,
): boolean {
  const launchEnv =
    launchSettings?.env !== undefined &&
    typeof launchSettings.env === "object" &&
    launchSettings.env !== null &&
    !Array.isArray(launchSettings.env)
      ? (launchSettings.env as Readonly<Record<string, string | undefined>>)
      : undefined;
  const hasExplicitOAuthToken =
    Boolean(claudeEnvValue(env, "CLAUDE_CODE_OAUTH_TOKEN", isWindows)?.trim()) ||
    (launchEnv !== undefined &&
      Boolean(claudeEnvValue(launchEnv, "CLAUDE_CODE_OAUTH_TOKEN", isWindows)?.trim()));
  const apiKeySource = capabilities.apiKeySource?.trim();
  const hasApiKey =
    apiKeySource !== undefined && apiKeySource.length > 0 && apiKeySource !== "none";
  return Boolean(capabilities.subscriptionType) && !hasApiKey && !hasExplicitOAuthToken;
}

/** @internal Exported for unit tests. */
export function resolveClaudeModelSettingsTarget(input: {
  readonly homePath: string;
  readonly launchArgs?: string;
  readonly settingSourcesOverride?: ReadonlyArray<ClaudeSettingSource>;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly customHome: boolean;
  readonly configDir: string;
  readonly cwd: string | null;
  readonly isWindows: boolean;
  readonly resolvePosix: (cwd: string, relativePath: string) => string;
}): {
  readonly sources: ReadonlyArray<ClaudeSettingSource>;
  readonly customHomeDir: string | undefined;
  readonly customRemoteSettingsDir?: string | undefined;
  readonly profileRoot?: string | undefined;
} {
  const configuredSources =
    input.settingSourcesOverride ??
    resolveClaudeLaunchArgSettingSources(input.launchArgs) ??
    DEFAULT_CLAUDE_SETTING_SOURCES;
  const includesUser = configuredSources.includes("user");
  const isCwdDependentPath = (value: string | undefined): value is string =>
    value !== undefined &&
    (input.isWindows
      ? !/^[a-zA-Z]:[\\/]/.test(value) && !/^[\\/]{2}/.test(value)
      : !value.startsWith("/"));
  const rawEnvConfigDir =
    input.homePath.trim().length > 0
      ? undefined
      : claudeEnvValue(input.processEnv, "CLAUDE_CONFIG_DIR", input.isWindows)?.trim() || undefined;
  const rawEnvHome =
    input.homePath.trim().length > 0 || rawEnvConfigDir !== undefined
      ? undefined
      : claudeEnvValue(
          input.processEnv,
          input.isWindows ? "USERPROFILE" : "HOME",
          input.isWindows,
        )?.trim() || undefined;
  // On Windows, root-relative (`\claude-config`) and drive-relative (`D:claude-config`) paths
  // depend on the turn cwd's drive or UNC share root even though `path.isAbsolute("\claude-config")`
  // is true. A cwd-relative default `HOME`/`USERPROFILE` also moves `<cwd>/<home>/.claude` (S270).
  const isCwdDependentEnvConfigDir = isCwdDependentPath(rawEnvConfigDir);
  const isCwdDependentEnvHome = !isCwdDependentEnvConfigDir && isCwdDependentPath(rawEnvHome);
  // S329: Also honor an absolute `CLAUDE_CONFIG_DIR` supplied via `processEnv` (for example,
  // title generation anchoring a relative profile to the project cwd before calling route()),
  // instead of falling back to the driver's default `configDir`.
  const resolvedEnvProfileRoot =
    rawEnvConfigDir !== undefined
      ? isCwdDependentEnvConfigDir
        ? input.cwd !== null
          ? input.isWindows
            ? anchorResolvedExecutablePath(rawEnvConfigDir, "win32", input.cwd)
            : input.resolvePosix(input.cwd, rawEnvConfigDir)
          : input.configDir
        : rawEnvConfigDir
      : isCwdDependentEnvHome
        ? input.cwd !== null
          ? input.isWindows
            ? NodePath.win32.join(
                anchorResolvedExecutablePath(rawEnvHome, "win32", input.cwd),
                ".claude",
              )
            : input.resolvePosix(input.resolvePosix(input.cwd, rawEnvHome), ".claude")
          : input.configDir
        : rawEnvHome !== undefined && input.customHome
          ? input.isWindows
            ? NodePath.win32.join(rawEnvHome, ".claude")
            : input.resolvePosix(rawEnvHome, ".claude")
          : undefined;
  const effectiveCustomRoot =
    resolvedEnvProfileRoot ?? (input.customHome ? input.configDir : undefined);
  const useCustomHomeReader = includesUser && effectiveCustomRoot !== undefined;
  const customHomeDir = useCustomHomeReader ? effectiveCustomRoot : undefined;
  // S338: Even when `--setting-sources` excludes `"user"`, live Claude still reads
  // `remote-settings.json` from the active custom profile root as managed policy.
  const customRemoteSettingsDir = customHomeDir === undefined ? effectiveCustomRoot : undefined;
  const profileRoot =
    isCwdDependentEnvConfigDir ||
    isCwdDependentEnvHome ||
    (rawEnvConfigDir !== undefined && rawEnvConfigDir !== input.configDir)
      ? effectiveCustomRoot
      : undefined;
  return {
    sources: useCustomHomeReader
      ? configuredSources.filter((source) => source !== "user")
      : configuredSources,
    customHomeDir,
    ...(customRemoteSettingsDir === undefined ? {} : { customRemoteSettingsDir }),
    ...(profileRoot === undefined ? {} : { profileRoot }),
  };
}

export type ClaudeDriverEnv =
  | ClaudeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  usage: claudeUsageReader,
  create: Effect.fn("ClaudeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    // The server cwd is $HOME in packaged desktop builds, and `claude`
    // wrappers that scope themselves to their cwd refuse to run there.
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const hostEnvironment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const processEnv = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      hostEnvironment,
    );
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const effectiveHomeDirectory = claudeUnwoundHomeDirectory(
      hostEnvironment,
      processEnv,
      yield* HostProcess.HomeDirectory,
      isWindows,
    );
    const driverWorkspaceEnvService = Option.getOrUndefined(
      yield* Effect.serviceOption(WorkspaceEnvironmentService),
    );
    const driverServerSettings = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSettingsService),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, effectiveHomeDirectory),
    } satisfies ClaudeSettings;
    const resolveMaintenance = yield* makeClaudeMaintenanceResolution({
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
      extendEnv: false,
      npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
    );
    const continuationGroupKey = yield* makeClaudeContinuationGroupKey(
      effectiveConfig,
      processEnv,
      instanceId,
    ).pipe(Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory));
    const configDir = yield* resolveClaudeHomePath(effectiveConfig, processEnv).pipe(
      Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
    );
    // S284: Status and capability probes run in `stateDir`, so resolve any cwd-dependent
    // `CLAUDE_CONFIG_DIR` against `stateDir` for organization/account lookup too.
    const probeConfigDir = resolveClaudeProfileDir({
      homePath: effectiveConfig.homePath,
      environment: processEnv,
      cwd: stateDir,
      fallbackHome: effectiveHomeDirectory,
      platform,
      path,
    });
    const accountConfigPath = yield* ClaudeResetCredits.claudeAccountConfigPath(
      effectiveConfig.homePath.trim() ||
        claudeEnvValue(processEnv, "CLAUDE_CONFIG_DIR", isWindows)?.trim()
        ? probeConfigDir
        : undefined,
    ).pipe(Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory));
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });

    const scopedLimitNames = yield* makeClaudeScopedLimitNames;
    // The SDK's user source reads from the raw server hostEnvironment, not the unwound child env.
    const customHome = isClaudeCustomHome(effectiveConfig, processEnv, hostEnvironment, isWindows);
    // Fingerprint the actual host probe environment (including CLAUDE_CONFIG_DIR from explicit
    // `homePath` and Windows USERPROFILE/PATH guards) so unchanged turns do not falsely diverge (S199/S229).
    const rawHostProbeEnv = yield* makeClaudeEnvironment(effectiveConfig, processEnv).pipe(
      Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
    );
    const hostProbeEnv: NodeJS.ProcessEnv = withWindowsClaudeEnvGuards(
      rawHostProbeEnv,
      effectiveHomeDirectory,
      isWindows,
    );
    // Only a successful probe records routes, so a failed one never sends turns back to slugs
    // the backend rejects.
    const readModelSettingsKey = (
      cwd: string | null,
      settingSourcesOverride?: ReadonlyArray<ClaudeSettingSource>,
      effectiveEnvOverride?: Readonly<Record<string, string | undefined>>,
    ) => {
      // S302: Honor caller-anchored profile environment (e.g. thread-title generation anchored
      // to the project cwd while launching in a scratch directory) when fingerprinting settings.
      const envForTarget = (effectiveEnvOverride ?? processEnv) as NodeJS.ProcessEnv;
      const target = resolveClaudeModelSettingsTarget({
        homePath: effectiveConfig.homePath,
        launchArgs: effectiveConfig.launchArgs,
        ...(settingSourcesOverride === undefined ? {} : { settingSourcesOverride }),
        processEnv: envForTarget,
        customHome:
          customHome ||
          isClaudeCustomHome(effectiveConfig, envForTarget, hostEnvironment, isWindows),
        configDir,
        cwd,
        isWindows,
        resolvePosix: (baseCwd, relativePath) => path.resolve(baseCwd, relativePath),
      });
      return resolveClaudeModelSettingsKey(
        target.sources,
        cwd,
        target.customHomeDir,
        isWindows,
        target.profileRoot,
        target.customRemoteSettingsDir,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    };
    const modelRoutes = yield* makeClaudeCodeModelRoutes(readModelSettingsKey, stateDir, {
      probeEnv: hostProbeEnv,
      isWindows,
      probeWorkspaceModels: (
        cwd,
        effectiveEnv,
        settingSourcesOverride,
        launchSettingsOverride,
        canLaunch,
      ) =>
        probeClaudeCapabilities(
          effectiveConfig,
          effectiveEnv as NodeJS.ProcessEnv,
          cwd ?? undefined,
          "models",
          processEnv,
          settingSourcesOverride,
          launchSettingsOverride,
          canLaunch,
        ).pipe(
          Effect.map((capabilities) => ({
            models: capabilities.models ?? [],
            ...(capabilities.apiProvider === undefined
              ? {}
              : { apiProvider: capabilities.apiProvider }),
            ...(capabilities.gatewayDiscoveryActive === true
              ? {
                  gatewayDiscoveryActive: true,
                  ...(capabilities.gatewayDiscoveryGraceMs === undefined
                    ? {}
                    : { gatewayDiscoveryGraceMs: capabilities.gatewayDiscoveryGraceMs }),
                }
              : {}),
          })),
          Effect.catch((error) =>
            Effect.succeed(
              error._tag === "ClaudeCapabilitiesProbeSdkError" && error.operation === "launchGuard"
                ? ("launch-rejected" as const)
                : undefined,
            ),
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
        ),
    });
    let readUsageFence: Effect.Effect<
      | {
          readonly accountSwitchVersion: number;
          readonly backendFingerprint: string | null | undefined;
          readonly hostProfileRoot: string;
          readonly currentHostAuthFingerprint: string | null | undefined;
        }
      | undefined
    > = Effect.undefined;
    // Retain reports until the registry subscribes; end its listener on teardown.
    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));
    const orchestrationAdapter = yield* createClaudeAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      },
      {
        scopedLimitNames,
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        captureUsageFence: Effect.suspend(() => readUsageFence),
        onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
        modelCatalog,
        routeModelCatalog: modelRoutes.route,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Claude orchestration adapter.",
            cause,
          }),
      ),
    );
    // Per-instance capabilities cache: keyed on binary + resolved HOME so
    // account-specific probes never share auth metadata across instances.
    // A transient miss may reuse the last account once, but its usage windows keep their age.
    const lastGoodCapabilities = yield* Ref.make<
      | {
          readonly generation: number;
          readonly settingsDigest: string | undefined;
          readonly capabilities: ClaudeCapabilitiesProbe;
        }
      | undefined
    >(undefined);
    let expectedCheckCommitGeneration: number | undefined;
    // R46 + R54 + R55: Capture the host settings snapshot (`--settings`, settings-derived baseUrl,
    // AND saved OAuth login state in `.claude.json` `oauthAccount` + `.credentials.json`)
    // alongside the capability probe so cache keys, fallback reuse, organization IDs, and query
    // usage fences catch both settings edits and saved-account switches before the next host probe.
    const credentialsPath = path.join(probeConfigDir, ".credentials.json");
    // R56: Never block turn startup or capability probes on a FIFO, special file, oversized file,
    // or hanging read when inspecting `.claude.json` or `.credentials.json`.
    const MAX_OAUTH_PROFILE_FILE_BYTES = 4 * 1024 * 1024;
    const OAUTH_PROFILE_READ_DEADLINE_MS = 500;
    const readBoundedProfileJsonFile = Effect.fnUntraced(function* (
      filePath: string,
      maxBytes: number,
    ) {
      const statResult = yield* fileSystem.stat(filePath).pipe(
        Effect.map((info) => ({ kind: "ok" as const, info })),
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed({ kind: "absent" as const })
              : Effect.succeed({ kind: "unverifiable" as const }),
        }),
        Effect.orElseSucceed(() => ({ kind: "unverifiable" as const })),
        Effect.timeoutOption(`${OAUTH_PROFILE_READ_DEADLINE_MS} millis`),
        Effect.map((maybe) =>
          Option.isSome(maybe) ? maybe.value : { kind: "unverifiable" as const },
        ),
      );
      if (statResult.kind !== "ok") return statResult;
      if (statResult.info.type !== "File" || Number(statResult.info.size) > maxBytes) {
        return { kind: "unverifiable" as const };
      }
      return yield* Effect.promise(() => readBoundedRegularFileDetailed(filePath, maxBytes)).pipe(
        Effect.timeoutOption(`${OAUTH_PROFILE_READ_DEADLINE_MS} millis`),
        Effect.flatMap((maybe) => {
          if (Option.isNone(maybe)) {
            return Effect.succeed({ kind: "unverifiable" as const });
          }
          const detailed = maybe.value;
          if (detailed.status === "ok") {
            return Effect.succeed({ kind: "ok" as const, raw: detailed.content });
          }
          if (detailed.status === "not-found") {
            return fileSystem.readFileString(filePath).pipe(
              Effect.map((raw) => ({ kind: "ok" as const, raw })),
              Effect.catchTags({
                PlatformError: (error) =>
                  error.reason._tag === "NotFound"
                    ? Effect.succeed({ kind: "absent" as const })
                    : Effect.succeed({ kind: "unverifiable" as const }),
              }),
              Effect.orElseSucceed(() => ({ kind: "unverifiable" as const })),
              Effect.timeoutOption(`${OAUTH_PROFILE_READ_DEADLINE_MS} millis`),
              Effect.map((mockRead) =>
                Option.isSome(mockRead) ? mockRead.value : { kind: "unverifiable" as const },
              ),
            );
          }
          return Effect.succeed({ kind: "unverifiable" as const });
        }),
      );
    });
    const readSavedOauthSnapshot = Effect.gen(function* () {
      const accountFile = yield* readBoundedProfileJsonFile(
        accountConfigPath,
        MAX_OAUTH_PROFILE_FILE_BYTES,
      );
      const accountRead =
        accountFile.kind === "absent"
          ? ({ verifiable: true, digest: "absent", organizationId: undefined } as const)
          : accountFile.kind === "unverifiable"
            ? ({ verifiable: false, digest: undefined, organizationId: undefined } as const)
            : (() => {
                try {
                  const parsed: unknown = JSON.parse(accountFile.raw);
                  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    return {
                      verifiable: false,
                      digest: undefined,
                      organizationId: undefined,
                    } as const;
                  }
                  const oauthAccount = (parsed as { readonly oauthAccount?: unknown }).oauthAccount;
                  const rawOrgId =
                    typeof oauthAccount === "object" &&
                    oauthAccount !== null &&
                    !Array.isArray(oauthAccount)
                      ? (oauthAccount as { readonly organizationUuid?: unknown }).organizationUuid
                      : undefined;
                  const organizationId =
                    typeof rawOrgId === "string" && rawOrgId.trim().length > 0
                      ? rawOrgId.trim()
                      : undefined;
                  return {
                    verifiable: true,
                    digest: hashCanonicalJson(oauthAccount ?? null),
                    organizationId,
                  } as const;
                } catch {
                  return {
                    verifiable: false,
                    digest: undefined,
                    organizationId: undefined,
                  } as const;
                }
              })();
      const credentialsFile = yield* readBoundedProfileJsonFile(
        credentialsPath,
        MAX_OAUTH_PROFILE_FILE_BYTES,
      );
      const credentialsRead =
        credentialsFile.kind === "absent"
          ? ({ verifiable: true, digest: "absent" } as const)
          : credentialsFile.kind === "unverifiable"
            ? ({ verifiable: false, digest: undefined } as const)
            : (() => {
                try {
                  const parsed: unknown = JSON.parse(credentialsFile.raw);
                  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    return { verifiable: false, digest: undefined } as const;
                  }
                  return {
                    verifiable: true,
                    digest: hashCanonicalJson(parsed),
                  } as const;
                } catch {
                  return { verifiable: false, digest: undefined } as const;
                }
              })();
      if (!accountRead.verifiable || !credentialsRead.verifiable) {
        return {
          verifiable: false as const,
          digest: undefined,
          organizationId: undefined,
        };
      }
      return {
        verifiable: true as const,
        digest: sha256Hex(`${accountRead.digest}\0${credentialsRead.digest}`),
        organizationId: accountRead.organizationId,
      };
    });
    const readHostProbeSettingsSnapshot = Effect.gen(function* () {
      const launchSettingsRead = yield* readClaudeLaunchArgSettingsStatus(
        effectiveConfig.launchArgs,
        stateDir,
        processEnv,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
        Effect.orElseSucceed(() => ({ status: "invalid" as const })),
      );
      const launchSettings =
        launchSettingsRead.status === "ok"
          ? (launchSettingsRead.settings as ClaudeSdkSettings)
          : undefined;
      const launchSettingsEnv =
        launchSettings !== undefined &&
        typeof launchSettings.env === "object" &&
        launchSettings.env !== null &&
        !Array.isArray(launchSettings.env)
          ? (launchSettings.env as Readonly<Record<string, unknown>>)
          : undefined;
      const launchSettingsDigest =
        launchSettingsRead.status === "absent"
          ? "absent"
          : launchSettingsRead.status === "ok"
            ? hashCanonicalJson(launchSettingsRead.settings)
            : undefined;
      const settingsKey = yield* readModelSettingsKey(stateDir).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const settingSources = resolveClaudeLaunchArgSettingSources(effectiveConfig.launchArgs);
      const settingsEnvRead = yield* readClaudeSettingsEnvWithStatus(
        effectiveConfig,
        stateDir,
        processEnv,
        true,
        launchSettingsEnv,
        settingSources,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
        Effect.orElseSucceed(() => ({
          env: {} as { readonly ANTHROPIC_BASE_URL?: string },
          complete: false,
        })),
      );
      const savedOauth = yield* readSavedOauthSnapshot;
      const baseUrl =
        settingsEnvRead.env.ANTHROPIC_BASE_URL ??
        claudeEnvValue(processEnv, "ANTHROPIC_BASE_URL", isWindows);
      const verifiable =
        settingsKey !== undefined &&
        launchSettingsDigest !== undefined &&
        settingsEnvRead.complete &&
        savedOauth.verifiable &&
        savedOauth.digest !== undefined;
      const settingsDigest = verifiable
        ? sha256Hex(
            `${settingsKey}\0${launchSettingsDigest}\0${baseUrl ?? ""}\0${savedOauth.digest}`,
          )
        : undefined;
      return {
        launchSettings,
        launchSettingsStatus: launchSettingsRead.status,
        settingsKey,
        baseUrl,
        verifiable,
        settingsDigest,
        savedOrganizationId: savedOauth.organizationId,
      };
    });
    const capabilitiesProbeCache = yield* Cache.makeWith(
      (cacheKey: string) =>
        Effect.gen(function* () {
          const requestedSettingsToken = cacheKey.slice(cacheKey.lastIndexOf("\0") + 1);
          // S344 + S349 + R46 + R47 + R48: Retry once if a concurrent account switch, invalidation,
          // or host settings edit occurs while probing; bind `probedSettingsBaseUrl` to the probe,
          // fail closed on invalid explicit `--settings` before launching, and never cache a
          // retried settings-B result under settings-A's cache key.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const preSettings = yield* readHostProbeSettingsSnapshot;
            if (preSettings.launchSettingsStatus === "invalid") {
              return yield* new ClaudeCapabilitiesProbeSdkError({
                operation: "settings",
                cause: new Error("Invalid explicit Claude --settings argument"),
              });
            }
            const hostLaunchSettings = preSettings.launchSettings;
            // S290 + S349: Capture settings fingerprint and invalidation generation BEFORE probing
            // so mid-probe settings edits or account invalidations never republish stale routes.
            const generationBeforeProbe = yield* modelRoutes.currentGeneration;
            const settingsKeyBeforeProbe = preSettings.settingsKey;
            const probeOutcome = yield* probeClaudeCapabilities(
              effectiveConfig,
              processEnv,
              stateDir,
              undefined,
              undefined,
              undefined,
              hostLaunchSettings,
            ).pipe(Effect.result);
            const postSettings = yield* readHostProbeSettingsSnapshot;
            const settingsDrifted =
              preSettings.settingsDigest !== postSettings.settingsDigest ||
              preSettings.baseUrl !== postSettings.baseUrl;
            if (settingsDrifted) {
              if (attempt === 0) continue;
              return {
                _tag: "stale" as const,
                capabilities: undefined,
                generation: undefined,
                cacheable: false,
              };
            }
            if (probeOutcome._tag === "Failure") {
              if ((yield* modelRoutes.currentGeneration) !== generationBeforeProbe) {
                if (attempt === 0) continue;
                return {
                  _tag: "stale" as const,
                  capabilities: undefined,
                  generation: undefined,
                  cacheable: false,
                };
              }
              const consumed = yield* Ref.modify(lastGoodCapabilities, (entry) =>
                entry !== undefined &&
                entry.generation <= generationBeforeProbe &&
                preSettings.settingsDigest !== undefined &&
                entry.settingsDigest === preSettings.settingsDigest
                  ? ([entry.capabilities, undefined] as const)
                  : ([undefined, entry] as const),
              );
              if (consumed === undefined) {
                return yield* probeOutcome.failure;
              }
              const workspaceId =
                usesSavedClaudeOAuth(consumed, processEnv, hostLaunchSettings, isWindows) &&
                (yield* usageAccess)
                  ? preSettings.savedOrganizationId
                  : undefined;
              if ((yield* modelRoutes.currentGeneration) !== generationBeforeProbe) {
                if (attempt === 0) continue;
                return {
                  _tag: "stale" as const,
                  capabilities: undefined,
                  generation: undefined,
                  cacheable: false,
                };
              }
              if (workspaceId === consumed.workspaceId) {
                return {
                  _tag: "fallback" as const,
                  capabilities: {
                    ...withoutUsage(consumed),
                    probedSettingsBaseUrl: preSettings.baseUrl ?? null,
                  },
                  settingsDigest: preSettings.settingsDigest,
                  generation: generationBeforeProbe,
                  cacheable: false,
                };
              }
              yield* modelRoutes.invalidate;
              expectedCheckCommitGeneration = yield* modelRoutes.currentGeneration;
              return yield* probeOutcome.failure;
            }
            const capabilities = probeOutcome.success;
            // S358 + S365 + R55: Only attach the saved login's organization ID when using saved
            // OAuth, and derive it from `preSettings` (the exact account read verified against
            // `postSettings`) so a post-probe account switch cannot pair A's usage with B's org ID.
            const workspaceId =
              usesSavedClaudeOAuth(capabilities, processEnv, hostLaunchSettings, isWindows) &&
              (yield* usageAccess)
                ? preSettings.savedOrganizationId
                : undefined;
            const resolvedCapabilities: ClaudeCapabilitiesProbe = {
              ...(preSettings.verifiable ? capabilities : withoutUsage(capabilities)),
              ...(workspaceId === undefined ? {} : { workspaceId }),
              probedSettingsBaseUrl: preSettings.baseUrl ?? null,
            };
            if ((yield* modelRoutes.currentGeneration) !== generationBeforeProbe) {
              if (attempt === 0) continue;
              return {
                _tag: "stale" as const,
                capabilities: undefined,
                generation: undefined,
                cacheable: false,
              };
            }
            const previousEntry = yield* Ref.get(lastGoodCapabilities);
            const currentSnap = yield* readCurrentSnapshot;
            const prevEmail = previousEntry?.capabilities.email ?? currentSnap?.auth.email;
            const prevWorkspaceId =
              previousEntry?.capabilities.workspaceId ?? currentSnap?.auth.workspaceId;
            const nextWorkspaceId = workspaceId;
            // S325 + S344: Invalidate old-account host and workspace routes whenever a full refresh
            // observes a different Claude account OR a confirmed sign-out (missing new identity).
            const switchedOrSignedOutOnRefresh =
              (prevEmail !== undefined &&
                (resolvedCapabilities.email === undefined ||
                  resolvedCapabilities.email.toLowerCase() !== prevEmail.toLowerCase())) ||
              (prevWorkspaceId !== undefined &&
                (nextWorkspaceId === undefined || nextWorkspaceId !== prevWorkspaceId));
            let effectiveRecordGeneration = generationBeforeProbe;
            if (switchedOrSignedOutOnRefresh) {
              yield* modelRoutes.invalidate;
              effectiveRecordGeneration = yield* modelRoutes.currentGeneration;
            }
            if ((yield* modelRoutes.currentGeneration) !== effectiveRecordGeneration) {
              if (attempt === 0) continue;
              return {
                _tag: "stale" as const,
                capabilities: undefined,
                generation: undefined,
                cacheable: false,
              };
            }
            yield* Ref.set(lastGoodCapabilities, {
              generation: effectiveRecordGeneration,
              settingsDigest: preSettings.settingsDigest,
              capabilities: resolvedCapabilities,
            });
            yield* modelRoutes.record(
              resolvedCapabilities.models ?? [],
              hostLaunchSettings,
              settingsKeyBeforeProbe,
              true,
              effectiveRecordGeneration,
            );
            return {
              _tag: "fresh" as const,
              capabilities: resolvedCapabilities,
              settingsDigest: preSettings.settingsDigest,
              generation: effectiveRecordGeneration,
              cacheable:
                preSettings.verifiable &&
                preSettings.settingsDigest !== undefined &&
                preSettings.settingsDigest === requestedSettingsToken,
            };
          }
          return {
            _tag: "stale" as const,
            capabilities: undefined,
            generation: undefined,
            cacheable: false,
          };
        }).pipe(
          Effect.ensuring(modelRoutes.settle),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          // Only fresh, settings-verifiable usage whose settings digest matches the cache key earns
          // the TTL; retries under changed settings, failures, fallbacks, and usage-less probes retry.
          Exit.isSuccess(exit) &&
          exit.value._tag === "fresh" &&
          exit.value.cacheable &&
          exit.value.capabilities.usage !== undefined
            ? CAPABILITIES_PROBE_TTL
            : Duration.zero,
      },
    );
    const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(
      effectiveConfig,
      stateDir,
      processEnv,
    ).pipe(Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory));
    // A probe holds the organization ID only if access was allowed, and is bound to the active
    // host settings digest so settings edits immediately miss the cache instead of mixing states.
    const resolveCapabilitiesWithState = Effect.gen(function* () {
      const allowed = yield* usageAccess;
      const hostSettings = yield* readHostProbeSettingsSnapshot;
      const settingsKeyToken = hostSettings.settingsDigest ?? "unverifiable";
      return yield* Cache.get(
        capabilitiesProbeCache,
        `${capabilitiesCacheKey}\0${allowed}\0${settingsKeyToken}`,
      );
    });

    // R52: Include both effective gateway URL and host settings digest (covering API key, custom
    // headers, apiKeyHelper, etc.) in the private backend fingerprint so same-visible-account auth
    // changes advance `accountSwitchVersion`, clear stale limits, and fence live rate-limit frames.
    const composeHostAuthFingerprint = (
      baseUrl: string | undefined,
      settingsDigest: string | undefined,
    ): string | null => {
      const gateway = resolveClaudeGatewayBackendInfo(baseUrl);
      if (settingsDigest === undefined) return gateway.backendFingerprint;
      return hashCanonicalJson({
        backend: gateway.backendFingerprint,
        settingsDigest,
      });
    };

    let pendingCheckLimitNames: ClaudeScopedLimitNames | undefined;
    const checkProvider = catalogService.refreshInBackground.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const checkStartGeneration = yield* modelRoutes.currentGeneration;
          expectedCheckCommitGeneration = checkStartGeneration;
          pendingCheckLimitNames = undefined;
          let staleProbeDetected = false;
          let probeGeneration: number | undefined;
          let probedSettingsBaseUrl: string | null | undefined;
          let probedSettingsDigest: string | undefined;
          const catalog = yield* modelCatalog;
          const provider = yield* checkClaudeProviderStatus(
            effectiveConfig,
            () =>
              resolveCapabilitiesWithState.pipe(
                Effect.map((result) => {
                  if (result._tag === "stale") {
                    staleProbeDetected = true;
                    expectedCheckCommitGeneration = -1;
                  } else {
                    probeGeneration = result.generation;
                    expectedCheckCommitGeneration = result.generation;
                    probedSettingsBaseUrl = result.capabilities?.probedSettingsBaseUrl;
                    probedSettingsDigest = result.settingsDigest;
                    if (result.capabilities?.usage !== undefined) {
                      pendingCheckLimitNames = claudeUsageResponseToLimits({
                        response: result.capabilities.usage,
                        checkedAt: result.capabilities.usageCheckedAt ?? "",
                      }).names;
                    }
                  }
                  return result.capabilities;
                }),
              ),
            processEnv,
            stateDir,
            catalog,
            undefined,
          );
          const currentGeneration = yield* modelRoutes.currentGeneration;
          // S344 + S349: If a newer account refresh invalidated this probe before or after
          // capability resolution, refuse publication and preserve the newer snapshot state.
          if (
            staleProbeDetected ||
            (probeGeneration !== undefined && currentGeneration !== probeGeneration)
          ) {
            expectedCheckCommitGeneration = -1;
            const current = yield* readCurrentSnapshot;
            return current ?? stampIdentity(provider);
          }
          if (provider.auth.status === "unauthenticated") {
            const targetGen = probeGeneration ?? checkStartGeneration;
            yield* Ref.update(lastGoodCapabilities, (entry) =>
              entry !== undefined && entry.generation <= targetGen ? undefined : entry,
            );
            yield* Cache.invalidateAll(capabilitiesProbeCache);
            yield* modelRoutes.invalidate;
            expectedCheckCommitGeneration = yield* modelRoutes.currentGeneration;
          }
          const stamped = stampIdentity(provider);
          // R49 + R52: Attach a private fingerprint of the full effective gateway URL AND host
          // settings digest so same-origin/same-visible-account auth switches advance the fence.
          if (probedSettingsBaseUrl !== undefined) {
            tagProviderBackendFingerprint(
              stamped,
              composeHostAuthFingerprint(probedSettingsBaseUrl ?? undefined, probedSettingsDigest),
            );
          }
          return stamped;
        }),
      ),
      // Disabled, failed version checks and interruption never reach the probe.
      Effect.ensuring(modelRoutes.settle),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
    );
    const isCheckCommitAllowed = Effect.map(
      modelRoutes.currentGeneration,
      (generation) =>
        expectedCheckCommitGeneration !== undefined && expectedCheckCommitGeneration === generation,
    );

    let readCurrentSnapshot: Effect.Effect<ServerProvider | undefined> = Effect.undefined;
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return undefined;
      const current = yield* readCurrentSnapshot;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      // R48: Capture settings snapshot before launching, fail closed on invalid explicit
      // `--settings`, and include backend identity in the returned usage result so switching
      // from OAuth to a gateway cannot retain stale OAuth limits on `probeFailed`.
      const preSettings = yield* readHostProbeSettingsSnapshot;
      if (preSettings.launchSettingsStatus === "invalid") {
        return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
      }
      const usageLaunchSettings = preSettings.launchSettings;
      const preGatewayInfo = resolveClaudeGatewayBackendInfo(preSettings.baseUrl);
      const preAuthFingerprint = composeHostAuthFingerprint(
        preSettings.baseUrl,
        preSettings.settingsDigest,
      );
      const currentFingerprint = getProviderBackendFingerprint(current);
      const probed = yield* probeClaudeCapabilities(
        effectiveConfig,
        processEnv,
        stateDir,
        "usageOnly",
        undefined,
        undefined,
        usageLaunchSettings,
      ).pipe(Effect.result);
      const postSettings = yield* readHostProbeSettingsSnapshot;
      if (
        postSettings.launchSettingsStatus === "invalid" ||
        !preSettings.verifiable ||
        !postSettings.verifiable ||
        preSettings.settingsDigest !== postSettings.settingsDigest ||
        preSettings.baseUrl !== postSettings.baseUrl
      ) {
        return undefined;
      }
      if (probed._tag === "Failure") {
        // R49 + R52: Fence failed initialization against settings drift (above) and clear stale
        // limits when captured settings already prove a backend/auth switch, without claiming auth succeeded.
        const knownBackendChanged =
          current !== undefined &&
          ((currentFingerprint !== undefined && currentFingerprint !== preAuthFingerprint) ||
            (preGatewayInfo.customApiEndpoint
              ? current.auth.type !== "customEndpoint" ||
                current.auth.endpoint !== preGatewayInfo.endpoint
              : current.auth.type === "customEndpoint" || current.auth.endpoint !== undefined));
        if (knownBackendChanged) {
          yield* Ref.set(lastGoodCapabilities, undefined);
          yield* Cache.invalidateAll(capabilitiesProbeCache);
          yield* modelRoutes.invalidate;
          return {
            usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
            auth: {
              status: "unknown" as const,
              type: preGatewayInfo.customApiEndpoint ? "customEndpoint" : null,
              endpoint: preGatewayInfo.endpoint ?? null,
              email: null,
              workspaceId: null,
              label: preGatewayInfo.customApiEndpoint ? "Custom API endpoint" : null,
              backendFingerprint: preAuthFingerprint,
            },
            onCommitted: () => Ref.set(scopedLimitNames, { overageIncluded: undefined }),
          };
        }
        return {
          usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
          auth: { backendFingerprint: preAuthFingerprint },
        };
      }
      const capabilities = probed.success;
      const usesSavedOAuth = usesSavedClaudeOAuth(
        capabilities,
        processEnv,
        usageLaunchSettings,
        isWindows,
      );
      const workspaceId =
        usesSavedOAuth && (yield* usageAccess) ? preSettings.savedOrganizationId : undefined;
      const identity = resolveClaudeProbeAuthIdentity(capabilities, preSettings.baseUrl);
      const auth = {
        status: identity.status,
        type: identity.type ?? null,
        endpoint: identity.endpoint ?? null,
        email: capabilities.email ?? null,
        workspaceId: workspaceId ?? null,
        backendFingerprint: preAuthFingerprint,
        ...(identity.label !== undefined ? { label: identity.label } : {}),
      };
      const switchedAccount =
        (currentFingerprint !== undefined && currentFingerprint !== preAuthFingerprint) ||
        (current !== undefined &&
          (identity.status !== current.auth.status ||
            (identity.type ?? undefined) !== current.auth.type ||
            (identity.endpoint ?? undefined) !== current.auth.endpoint)) ||
        (capabilities.email !== undefined &&
          current?.auth.email !== undefined &&
          capabilities.email.toLowerCase() !== current.auth.email.toLowerCase()) ||
        (current?.auth.email !== undefined && capabilities.email === undefined) ||
        (workspaceId !== undefined &&
          current?.auth.workspaceId !== undefined &&
          workspaceId !== current.auth.workspaceId) ||
        (current?.auth.workspaceId !== undefined && workspaceId === undefined);
      if (switchedAccount) {
        yield* Ref.set(lastGoodCapabilities, undefined);
        yield* Cache.invalidateAll(capabilitiesProbeCache);
        yield* modelRoutes.invalidate;
      }
      if (!capabilities.usage) {
        return {
          usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
          auth,
          // R53: Clear old account's model-scoped limit names only if this probe commits an account switch.
          onCommitted: ({
            switchedAccount: committedSwitch,
          }: {
            readonly switchedAccount: boolean;
            readonly retainedPreviousUsageLimits: boolean;
          }) =>
            committedSwitch
              ? Ref.set(scopedLimitNames, { overageIncluded: undefined })
              : Effect.void,
        };
      }
      const { limits: usageLimits, names: probedLimitNames } = claudeUsageResponseToLimits({
        response: capabilities.usage,
        checkedAt: capabilities.usageCheckedAt ?? checkedAt,
      });
      return {
        usageLimits,
        auth,
        // R53 + R66: Update `scopedLimitNames` only after `ManagedServerProvider` accepts the
        // probe AND its quota rows actually won (keep the existing mapping when previous healthy
        // limits were retained across a failed/stale probe).
        onCommitted: ({ retainedPreviousUsageLimits }) =>
          retainedPreviousUsageLimits ? Effect.void : Ref.set(scopedLimitNames, probedLimitNames),
      };
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ClaudeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        modelCatalog.pipe(
          Effect.flatMap((catalog) => makePendingClaudeProvider(settings.provider, catalog)),
          Effect.map(stampIdentity),
        ),
      checkProvider,
      isCheckCommitAllowed,
      onCheckCommitted: ({
        snapshot: committedSnapshot,
        switchedAccount,
        retainedPreviousUsageLimits,
      }) => {
        const names = pendingCheckLimitNames;
        pendingCheckLimitNames = undefined;
        // R67: Preserve existing model-bucket names when a health-check commit retained the
        // previous healthy quota rows over a failed/stale probe.
        if (names !== undefined && !retainedPreviousUsageLimits) {
          return Ref.set(scopedLimitNames, names);
        }
        return switchedAccount || committedSnapshot.auth.status === "unauthenticated"
          ? Ref.set(scopedLimitNames, { overageIncluded: undefined })
          : Effect.void;
      },
      checkUsageLimits,
      invalidateUsageCache: Cache.invalidateAll(capabilitiesProbeCache),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.flatMap((enrichedSnapshot) =>
            modelCatalog.pipe(
              Effect.map((catalog) =>
                scopeClaudeUpgradeMessageToChannel(catalog, enrichedSnapshot),
              ),
            ),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    readCurrentSnapshot = snapshot.getSnapshot;
    const hostProfileRoot = yield* resolveClaudeHomePath(effectiveConfig, processEnv).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
    );
    readUsageFence =
      snapshot.currentAccountFence === undefined
        ? Effect.undefined
        : snapshot.currentAccountFence.pipe(
            Effect.flatMap((fence) =>
              readHostProbeSettingsSnapshot.pipe(
                Effect.timeoutOption("1 second"),
                Effect.map((maybeHostSettings) => {
                  const hostSettings = Option.getOrUndefined(maybeHostSettings);
                  return {
                    ...fence,
                    hostProfileRoot,
                    // R53 + R56: Re-read the live host settings fingerprint at query launch with a
                    // bounded timeout so a credential edit cannot publish limits under the old fence
                    // and a blocked profile/settings file can never stall turn startup.
                    currentHostAuthFingerprint:
                      hostSettings !== undefined && hostSettings.verifiable
                        ? composeHostAuthFingerprint(
                            hostSettings.baseUrl,
                            hostSettings.settingsDigest,
                          )
                        : undefined,
                  };
                }),
              ),
            ),
          );

    // S348 + S369: Build composer workspace environments with the exact same host baseline and
    // pinned profile variables as ClaudeAdapterV2 so direnv cache entries are shared and workspace
    // `.envrc` files can never retarget `CLAUDE_CONFIG_DIR`, `HOME`/`USERPROFILE`, or session vars.
    const composerPinnedEntrypoint = claudeEnvValue(
      processEnv,
      "CLAUDE_CODE_ENTRYPOINT",
      isWindows,
    );
    const composerPinnedTaskListId = claudeEnvValue(
      processEnv,
      "CLAUDE_CODE_TASK_LIST_ID",
      isWindows,
    );
    const composerRawConfigDir = claudeEnvValue(processEnv, "CLAUDE_CONFIG_DIR", isWindows)?.trim();
    const composerExplicitConfigDir =
      effectiveConfig.homePath.trim().length > 0
        ? configDir
        : composerRawConfigDir && composerRawConfigDir.length > 0
          ? composerRawConfigDir
          : undefined;
    const composerHomeKey = isWindows ? "USERPROFILE" : "HOME";
    const composerRawEnvHome =
      claudeEnvValue(processEnv, composerHomeKey, isWindows)?.trim() || undefined;
    const composerHostEnvHome =
      composerRawEnvHome ?? (isWindows ? resolveOsAccountHomeDirectory() : undefined);
    const composerSanitizedSessionVars = [...CLAUDE_HOST_SESSION_VARIABLES, "ELECTRON_RUN_AS_NODE"];
    const composerInstanceOverrides = providerInstanceEnvironmentOverrides(
      environment,
      processEnv,
      platform,
    );
    const composerAllowedSessionVars = new Set<string>();
    if (composerInstanceOverrides !== undefined) {
      for (const name of composerSanitizedSessionVars) {
        if (claudeEnvValue(composerInstanceOverrides, name, isWindows) !== undefined) {
          composerAllowedSessionVars.add(name);
        }
      }
    }
    const buildComposerWorkspaceEnv = (
      delta: WorkspaceEnvironmentDelta,
      capturedHostEnv: NodeJS.ProcessEnv,
    ): NodeJS.ProcessEnv => {
      const env = composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: capturedHostEnv,
        isWindows,
        delta,
        ...(composerInstanceOverrides === undefined
          ? {}
          : { instanceEnv: composerInstanceOverrides }),
      }).env;
      for (const name of composerSanitizedSessionVars) {
        if (!composerAllowedSessionVars.has(name)) {
          setOrDeleteClaudeEnv(env, name, undefined, isWindows);
        }
      }
      if (composerPinnedEntrypoint !== undefined) {
        setOrDeleteClaudeEnv(env, "CLAUDE_CODE_ENTRYPOINT", composerPinnedEntrypoint, isWindows);
      }
      setOrDeleteClaudeEnv(env, "CLAUDE_CODE_TASK_LIST_ID", composerPinnedTaskListId, isWindows);
      setOrDeleteClaudeEnv(env, "CLAUDE_CONFIG_DIR", composerExplicitConfigDir, isWindows);
      setOrDeleteClaudeEnv(env, composerHomeKey, composerHostEnvHome, isWindows);
      if (isWindows && claudeEnvValue(env, "PATH", true) === undefined) {
        env.PATH = "";
      }
      return env;
    };
    const isManagedRuntimeCeilingActive = Effect.gen(function* () {
      if (host.settings.managedRuntimeModeCeiling !== undefined) return true;
      const callSettings = Option.getOrUndefined(
        yield* Effect.serviceOption(ServerSettingsService),
      );
      return (
        (callSettings ?? driverServerSettings)?.managedPolicy?.limits?.maxRuntimeMode !== undefined
      );
    });
    const textGeneration = yield* makeClaudeTextGeneration(
      effectiveConfig,
      processEnv,
      modelCatalog,
      modelRoutes.route,
      TextGenerationOperations.makeWorkspaceResolver({
        fileSystem,
        path,
        hostEnvironment,
        isWindows,
        service: driverWorkspaceEnvService,
        managed: isManagedRuntimeCeilingActive,
        compose: buildComposerWorkspaceEnv,
      }),
    ).pipe(Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory));
    const MAX_LAST_WORKSPACE_ENV_STATES = 64;
    const lastWorkspaceSnapshotEnvState = new Map<string, string>();
    const rememberWorkspaceEnvState = (cwd: string, stateKey: string) => {
      lastWorkspaceSnapshotEnvState.delete(cwd);
      lastWorkspaceSnapshotEnvState.set(cwd, stateKey);
      if (lastWorkspaceSnapshotEnvState.size > MAX_LAST_WORKSPACE_ENV_STATES) {
        const oldest = lastWorkspaceSnapshotEnvState.keys().next();
        if (!oldest.done) lastWorkspaceSnapshotEnvState.delete(oldest.value);
      }
    };
    const resolveComposerWorkspaceState = Effect.fnUntraced(function* (
      cwd: string,
      mode: "staleCheck" | "scan" = "scan",
    ) {
      // R63 + R68: Bound physical snapshot resolution (path + POSIX dev:ino) with a 1 s deadline
      // so stalled mounts fail fast and same-path directory replacements invalidate cached rows.
      const maybeResolvedSnapshot = yield* resolvePhysicalDirectorySnapshot(cwd, isWindows).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.timeoutOption("1000 millis"),
      );
      if (Option.isNone(maybeResolvedSnapshot)) {
        return { timedOut: true as const };
      }
      const resolvedCwd = maybeResolvedSnapshot.value?.physical ?? cwd;
      const resolvedIdentity = maybeResolvedSnapshot.value?.identity ?? "missing";
      // S343: Under a managed runtime ceiling, the administrator owns the whole launch
      // environment; never resolve or apply workspace direnv in the composer either.
      const managedLocked = yield* isManagedRuntimeCeilingActive;
      // R48: Capture one host baseline snapshot and include its fingerprint in every provenance
      // state (including absent, locked, and error direnv states) so host routing variable edits
      // invalidate cached workspace catalogs and fence in-flight scans.
      const capturedHostEnv = { ...hostEnvironment };
      const baselineGeneration = workspaceBaselineFingerprint(capturedHostEnv, isWindows);
      const workspaceEnvService =
        Option.getOrUndefined(yield* Effect.serviceOption(WorkspaceEnvironmentService)) ??
        driverWorkspaceEnvService;
      let delta: WorkspaceEnvironmentDelta = {};
      let direnvStateKey: string;
      if (managedLocked || workspaceEnvService === undefined) {
        direnvStateKey = managedLocked ? "locked" : "none";
      } else {
        // R65 + R67 + R68: `workspaceEnvironment.ts` bounds every filesystem check at 5s and allows
        // a 120s cold `direnv export` (+ 1s SIGKILL grace) plus up to 3x10s status checks. Give
        // full scans 160s headroom so healthy near-120s cold exports with pre/post verification
        // never trip prematurely; in `staleCheck` (5s), signal `direnvPending` to join the export.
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
        if (resolution === undefined) {
          direnvStateKey = "error";
        } else if (resolution.status === "ready") {
          delta = resolution.delta;
          direnvStateKey = `ready\0${resolution.generation}`;
        } else {
          direnvStateKey = resolution.status;
        }
      }
      const workspaceEnv = buildComposerWorkspaceEnv(delta, capturedHostEnv);
      // R42 + R43 + R47 + R64 + R66: Fingerprint model settings, plugin/skill/effort-cap settings,
      // and workspace-relative `--settings` in parallel under one 2s deadline so total provenance
      // validation fits well inside ProviderRegistry's outer budget.
      const settingSources = resolveClaudeLaunchArgSettingSources(effectiveConfig.launchArgs);
      const maybeSettingsReads = yield* Effect.all(
        [
          readModelSettingsKey(resolvedCwd, undefined, workspaceEnv).pipe(
            Effect.orElseSucceed(() => undefined),
          ),
          readClaudeComposerCatalogSettingsDigest(
            effectiveConfig,
            resolvedCwd,
            workspaceEnv,
            settingSources,
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
            Effect.orElseSucceed(() => undefined),
          ),
          readClaudeLaunchArgSettingsStatus(
            effectiveConfig.launchArgs,
            resolvedCwd,
            workspaceEnv,
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => ({ status: "invalid" as const })),
          ),
        ] as const,
        { concurrency: "unbounded" },
      ).pipe(Effect.timeoutOption("2 seconds"));
      if (Option.isNone(maybeSettingsReads)) {
        return { timedOut: true as const };
      }
      const [settingsKey, catalogSettingsDigest, launchSettingsRead] = maybeSettingsReads.value;
      const launchSettings =
        launchSettingsRead.status === "ok"
          ? (launchSettingsRead.settings as ClaudeSdkSettings)
          : undefined;
      // R44 + R46 + R48: Distinguish an absent `--settings` flag (`"absent"`) from an invalid
      // explicit value (`undefined`), and hash iteratively into SHA-256 without recursion.
      const launchSettingsKey =
        launchSettingsRead.status === "absent"
          ? "absent"
          : launchSettingsRead.status === "ok"
            ? hashCanonicalJson(launchSettingsRead.settings)
            : undefined;
      // R42 + R56 + R63 + R68: Sample routeGeneration and re-verify the physical directory
      // snapshot (path + POSIX dev:ino) under a bounded deadline AFTER all awaited I/O.
      const maybePostResolvedSnapshot = yield* resolvePhysicalDirectorySnapshot(
        cwd,
        isWindows,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.timeoutOption("1000 millis"),
      );
      if (Option.isNone(maybePostResolvedSnapshot)) {
        return { timedOut: true as const };
      }
      const postResolvedCwd = maybePostResolvedSnapshot.value?.physical ?? cwd;
      const postResolvedIdentity = maybePostResolvedSnapshot.value?.identity ?? "missing";
      const physicalDrifted =
        postResolvedCwd !== resolvedCwd || postResolvedIdentity !== resolvedIdentity;
      const routeGeneration = yield* modelRoutes.currentGeneration;
      const baseStateKey = `${resolvedCwd}\0id=${resolvedIdentity}\0routeGen=${routeGeneration}\0baseline=${baselineGeneration}\0${direnvStateKey}`;
      return {
        timedOut: false as const,
        routeGeneration,
        resolvedCwd,
        delta,
        workspaceEnv,
        launchSettings,
        launchSettingsStatus: launchSettingsRead.status,
        launchSettingsKey,
        baseStateKey,
        physicalDrifted,
        stateKey:
          physicalDrifted ||
          settingsKey === undefined ||
          launchSettingsKey === undefined ||
          catalogSettingsDigest === undefined
            ? undefined
            : sha256Hex(
                `${baseStateKey}\0launch=${launchSettingsKey}\0settings=${settingsKey}\0catalog=${catalogSettingsDigest}`,
              ),
      };
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
        ...fallbackContinuationIdentity,
        continuationKey: continuationGroupKey,
      },
      displayName,
      accentColor,
      enabled,
      snapshot,
      // S357: Explicit model refresh clears both host capability probes and runtime workspace routes.
      invalidateCaches: Effect.sync(() => {
        lastWorkspaceSnapshotEnvState.clear();
      }).pipe(
        Effect.andThen(Cache.invalidateAll(capabilitiesProbeCache)),
        Effect.andThen(modelRoutes.invalidate),
      ),
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      // S378 + R42 + R43: Detect physical cwd, worktree creation, settings, route-generation, or
      // direnv changes against the specific cached row's published provenance (when provided by
      // ProviderRegistry) and treat unverifiable settings provenance as stale.
      isWorkspaceSnapshotStale: Effect.fn("ClaudeDriver.isWorkspaceSnapshotStale")(function* (
        cwd: string,
        options?: { readonly publishedProvenanceKey?: string | undefined },
      ) {
        const recorded =
          options !== undefined
            ? options.publishedProvenanceKey
            : lastWorkspaceSnapshotEnvState.get(cwd);
        if (recorded === undefined) return true;
        const current = yield* resolveComposerWorkspaceState(cwd, "staleCheck");
        if (current.timedOut) return "timedOut" as const;
        if ("direnvPending" in current && current.direnvPending) return true;
        if (current.physicalDrifted) return true;
        if (current.stateKey === undefined) return true;
        return current.stateKey !== recorded;
      }),
      // Unreadable settings report no limit; the thread's own notice covers a refused mode.
      // S354 + R63 + R64: Bound both physical cwd resolution and subsequent settings I/O under one
      // 1.5 s deadline so a stalled mount cannot hang the runtime-mode RPC.
      runtimeModeLimitsForCwd: Effect.fn("ClaudeDriver.runtimeModeLimitsForCwd")(
        function* (cwd: string) {
          const maybeLimits = yield* Effect.gen(function* () {
            const resolvedCwd =
              (yield* resolvePhysicalDirectoryPath(cwd, isWindows).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              )) ?? cwd;
            const cwdConfigDir = resolveClaudeProfileDir({
              homePath: effectiveConfig.homePath,
              environment: processEnv,
              cwd: resolvedCwd,
              fallbackHome: effectiveHomeDirectory,
              platform,
              path,
            });
            const cwdCustomHome =
              customHome ||
              hasCwdDependentClaudeConfigDir(effectiveConfig.homePath, processEnv, isWindows);
            const availability = yield* resolveClaudeModeAvailability({
              settings: effectiveConfig,
              homePath: cwdConfigDir,
              customHome: cwdCustomHome,
              cwd: resolvedCwd,
              fileSystem,
              path,
            });
            return availability.autoDisabledBy === undefined
              ? []
              : [{ mode: "auto" as const, reason: availability.autoDisabledBy }];
          }).pipe(Effect.timeoutOption("1500 millis"));
          return Option.isSome(maybeLimits) ? maybeLimits.value : [];
        },
        Effect.orElseSucceed(() => []),
        Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
      ),
      snapshotForCwd: Effect.fn("ClaudeDriver.snapshotForCwd")(
        function* (cwd: string) {
          const machineSnapshot = yield* snapshot.getSnapshot;
          // S320 + S343 + S348 + S369 + S378 + R42: Resolve workspace direnv and effective
          // settings with the exact same host baseline and profile pinning as ClaudeAdapterV2.
          const workspaceState = yield* resolveComposerWorkspaceState(cwd, "scan");
          if (workspaceState.timedOut || "direnvPending" in workspaceState) {
            lastWorkspaceSnapshotEnvState.delete(cwd);
            return yield* new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail:
                "cancelled" in workspaceState
                  ? workspaceState.cancelled
                  : "Timed out resolving workspace directory for Claude discovery.",
            });
          }
          if (workspaceState.physicalDrifted) {
            lastWorkspaceSnapshotEnvState.delete(cwd);
            return { ...machineSnapshot, discardStale: true };
          }
          // R46: Never probe Claude without `--settings` when an explicit `--settings` flag is
          // invalid/missing/unreadable; live turns reject the launch, so fail closed without
          // publishing default-configuration models or slash commands.
          if (workspaceState.launchSettingsStatus === "invalid") {
            lastWorkspaceSnapshotEnvState.delete(cwd);
            return {
              ...machineSnapshot,
              skills: [],
              slashCommands: [],
              slashCommandsPending: true,
              workspaceModels: [],
              workspaceModelsPending: true,
            };
          }
          const catalog = yield* modelCatalog;
          const workspaceSnapshot = yield* probeClaudeWorkspaceSnapshot(
            effectiveConfig,
            machineSnapshot,
            workspaceState.resolvedCwd,
            workspaceState.workspaceEnv,
            processEnv,
            catalog,
            workspaceState.launchSettings ?? null,
          );
          const postState = yield* resolveComposerWorkspaceState(cwd, "scan");
          if (postState.timedOut || "direnvPending" in postState) {
            lastWorkspaceSnapshotEnvState.delete(cwd);
            return { ...workspaceSnapshot, discardStale: true };
          }
          const provenanceDrifted =
            postState.physicalDrifted ||
            postState.baseStateKey !== workspaceState.baseStateKey ||
            postState.launchSettingsKey !== workspaceState.launchSettingsKey ||
            (workspaceState.stateKey !== undefined &&
              postState.stateKey !== undefined &&
              postState.stateKey !== workspaceState.stateKey);
          if (provenanceDrifted) {
            lastWorkspaceSnapshotEnvState.delete(cwd);
            return { ...workspaceSnapshot, discardStale: true };
          }
          // R43: When any settings source is unreadable (`stateKey === undefined`), never mark the
          // composer result complete/current or record a fresh provenance key.
          if (workspaceState.stateKey === undefined || postState.stateKey === undefined) {
            lastWorkspaceSnapshotEnvState.delete(cwd);
            return {
              ...workspaceSnapshot,
              workspaceModelsPending: true,
            };
          }
          const verifiedStateKey = workspaceState.stateKey;
          // S378: Record the workspace env + account generation ONLY when ProviderRegistry actually
          // publishes a complete snapshot so discarded or pending probes never look fresh.
          if (
            !workspaceSnapshot.slashCommandsPending &&
            !workspaceSnapshot.workspaceModelsPending
          ) {
            return {
              ...workspaceSnapshot,
              workspaceProvenanceKey: verifiedStateKey,
              onPublish: () => {
                rememberWorkspaceEnvState(cwd, verifiedStateKey);
              },
            };
          }
          return {
            ...workspaceSnapshot,
            workspaceProvenanceKey: verifiedStateKey,
          };
        },
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
      ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
