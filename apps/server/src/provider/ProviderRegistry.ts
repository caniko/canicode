import {
  defaultInstanceIdForDriver,
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ProviderRuntimeModeLimit,
  type SecretReference,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hasProviderUsageLimits } from "@t3tools/shared/usageLimits";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  getProviderAccountSwitchVersion,
  getProviderBackendFingerprint,
  getProviderSourceOrder,
  preserveProviderSnapshotMeta,
} from "@t3tools/provider-core/server/managedProvider";
import { BUNDLED_CLAUDE_MODEL_CATALOG, resolveClaudeModelCatalog } from "./ClaudeModelCatalog.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ServerConfig from "../config.ts";
import { refreshPathFromLoginShell, refreshWindowsPath } from "../os-jank.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import type {
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
  latestProviderVersionCacheKeys,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderSnapshotSource } from "./builtInProviderCatalog.ts";

// The delegation ledger records effort tiers, not provider option values.
export function delegationEffort(
  driver: ProviderDriverKind | undefined,
  option: ProviderOptionSelection | undefined,
) {
  const value = option?.value ?? "medium";
  if (driver === "claudeAgent") {
    if (option?.id === "effort") {
      if (value === "ultracode") return "xhigh";
      // Ultrathink is a prompt prefix, not an override of the default runtime effort.
      if (value === "ultrathink") return "medium";
    }
    if (option?.id === "thinking" && typeof value === "boolean") {
      return value ? "medium" : "low";
    }
  }
  if (
    (driver === "codex" &&
      option?.id === "reasoningEffort" &&
      (value === "none" || value === "minimal")) ||
    ((driver === "pi" || driver === "ohmypi") &&
      option?.id === "thinking" &&
      (value === "off" || value === "minimal"))
  ) {
    return "low";
  }
  return value;
}

export type ProviderMaintenanceActionKind = "update";

export class ProviderRegistry extends Context.Service<
  ProviderRegistry,
  {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly refresh: (
      provider?: ProviderDriverKind,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Unknown instance ids return the cached list without error. */
    readonly refreshInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Re-reads secret-backed environments first, so a fixed secret applies without a restart. */
    readonly reloadSecretsAndRefresh: (
      instanceId?: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /**
     * Rebuilds and re-checks enabled instances not yet found installed after the host environment
     * changed. Drivers copy the environment when built, so only a rebuild sees a later PATH.
     */
    readonly rebuildMissingAndRefresh: Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Rebuilds and refreshes only the instances that read a secret, with the value the caller just read. */
    readonly applySecretAndRefresh: (
      reference: SecretReference,
      value: string,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /** Only refreshed instances can verify an update; the published list still includes every row. */
    readonly refreshAfterUpdate: (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly refreshWorkspaceSnapshot: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      /** Directory the driver scans; the snapshot stays keyed by `cwd`. Defaults to `cwd`. */
      readonly scanCwd?: string;
      /** Re-resolves the effective scan directory before publishing; returns `null` if resolution times out. */
      readonly resolveScanCwd?: () => Effect.Effect<string | null>;
      readonly fresh?: boolean;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    /**
     * Modes the instance offers that cannot run in `scanCwd`. Empty for an unknown instance and
     * for a provider that reports none.
     */
    readonly runtimeModeLimits: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly scanCwd: string;
    }) => Effect.Effect<ReadonlyArray<ProviderRuntimeModeLimit>>;

    /**
     * Drop T3-owned model caches before an explicit model refresh. Pass the
     * target of the refresh that follows. Background and ordinary refreshes
     * keep their cache timers and must not call this.
     */
    readonly invalidateModelCaches: (input: {
      readonly instanceId?: ProviderInstanceId | undefined;
      readonly cwd?: string | undefined;
      readonly fresh?: boolean | undefined;
    }) => Effect.Effect<void>;

    /**
     * For an opened model picker: refetch a model manifest older than a few
     * minutes. When it changed, recheck latest CLI versions and probe providers.
     */
    readonly refreshModelCatalog: Effect.Effect<void>;

    /** Refresh usage limits without login-shell PATH, maintenance, or full health probes. */
    readonly refreshUsageLimits: (instanceId?: ProviderInstanceId) => Effect.Effect<void>;

    readonly getProviderMaintenanceCapabilitiesForInstance: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<ProviderMaintenanceCapabilities>;

    readonly setProviderMaintenanceActionState: (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly action: ProviderMaintenanceActionKind;
      readonly state: ServerProviderUpdateState | null;
      readonly targetVersion?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<ServerProvider>>;

    readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProvider>>;
    /** Subscribe before reading a snapshot to retain revisions published before lazy stream startup. */
    readonly subscribeChanges?: Effect.Effect<
      Stream.Stream<ReadonlyArray<ServerProvider>>,
      never,
      Scope.Scope
    >;
  }
>()("t3/provider/ProviderRegistry") {}

const loadProviders = (
  providerSources: ReadonlyArray<ProviderSnapshotSource>,
): Effect.Effect<ReadonlyArray<ServerProvider>> =>
  Effect.forEach(
    providerSources,
    (providerSource) =>
      providerSource.getSnapshot.pipe(
        Effect.flatMap((snapshot) => correlateSnapshotWithSource(providerSource, snapshot)),
      ),
    {
      concurrency: "unbounded",
    },
  );

const makeManualProviderMaintenanceCapabilities = (provider: ProviderDriverKind) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });

const hasModelCapabilities = (model: ServerProvider["models"][number]): boolean =>
  (model.capabilities?.optionDescriptors?.length ?? 0) > 0;

const MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER = 16;
let nextWorkspaceBasisEpochCounter = 0;

function advanceWorkspaceRescannedAt(
  previous: ServerProvider["workspaceRescannedAt"],
  nowMs: number,
): NonNullable<ServerProvider["workspaceRescannedAt"]> {
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;
  const prevMs = previous === undefined ? Number.NEGATIVE_INFINITY : Date.parse(previous);
  const nextMs = Number.isFinite(prevMs) && safeNowMs <= prevMs ? prevMs + 1 : safeNowMs;
  return DateTime.formatIso(DateTime.makeUnsafe(nextMs)) as NonNullable<
    ServerProvider["workspaceRescannedAt"]
  >;
}

export const preserveProviderMeta = preserveProviderSnapshotMeta;

export function stripProviderWorkspaceRow(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
  cwd: string,
): ReadonlyArray<ServerProvider> {
  return providers.map((provider) => {
    if (provider.instanceId !== instanceId || provider.workspaceSnapshots === undefined) {
      return provider;
    }
    const nextSnapshots = provider.workspaceSnapshots.filter((snapshot) => snapshot.cwd !== cwd);
    if (nextSnapshots.length === provider.workspaceSnapshots.length) {
      return provider;
    }
    return preserveProviderMeta(provider, {
      ...provider,
      workspaceSnapshots: nextSnapshots,
    });
  });
}

function dropProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string,
  invalidatedAtMs?: number,
  options?: { readonly advanceWhenAbsent?: boolean },
): ServerProvider {
  const hadSnapshot =
    provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd) === true;
  if (!hadSnapshot && !(options?.advanceWhenAbsent === true && invalidatedAtMs !== undefined)) {
    return provider;
  }
  return preserveProviderMeta(provider, {
    ...provider,
    ...(hadSnapshot
      ? {
          workspaceSnapshots: provider.workspaceSnapshots!.filter(
            (snapshot) => snapshot.cwd !== cwd,
          ),
        }
      : {}),
    ...(invalidatedAtMs === undefined
      ? {}
      : {
          workspaceRescannedAt: advanceWorkspaceRescannedAt(
            provider.workspaceRescannedAt,
            invalidatedAtMs,
          ),
        }),
  });
}

export function upsertProviderWorkspaceSnapshot(
  provider: ServerProvider,
  cwd: string,
  scopedSnapshot: ProviderWorkspaceSnapshot,
  options?: {
    readonly retainPrevious?: boolean;
    readonly previousVerifiedModels?: ReadonlyArray<ServerProvider["models"][number]>;
  },
): ServerProvider {
  const previousSnapshot =
    options?.retainPrevious === false
      ? undefined
      : provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
  const optionDescriptors = scopedSnapshot.optionDescriptors ?? previousSnapshot?.optionDescriptors;
  const resolvedModels = scopedSnapshot.workspaceModelsPending
    ? (scopedSnapshot.workspaceModels ??
      previousSnapshot?.models ??
      (options?.retainPrevious === false ? undefined : options?.previousVerifiedModels))
    : scopedSnapshot.workspaceModels;
  // R62: Preserve explicit empty workspace model inventories (`models: []`) even when the
  // machine catalog is also empty so downstream validation distinguishes authoritative empty
  // workspace inventories from absent/advisory model lists.
  const models =
    resolvedModels !== undefined &&
    resolvedModels.length > 0 &&
    Equal.equals(resolvedModels, provider.models)
      ? undefined
      : resolvedModels;
  const workspaceSnapshot = {
    cwd,
    checkedAt: scopedSnapshot.checkedAt,
    slashCommands: scopedSnapshot.slashCommandsPending
      ? (previousSnapshot?.slashCommands ?? scopedSnapshot.slashCommands)
      : scopedSnapshot.slashCommands,
    ...(scopedSnapshot.slashCommandsPending ? { slashCommandsPending: true } : {}),
    skills: scopedSnapshot.skills,
    ...(optionDescriptors === undefined ? {} : { optionDescriptors }),
    ...(models === undefined ? {} : { models }),
    ...(scopedSnapshot.workspaceModelsPending ? { modelsPending: true } : {}),
  } satisfies NonNullable<ServerProvider["workspaceSnapshots"]>[number];
  return preserveProviderMeta(provider, {
    ...provider,
    workspaceSnapshots: [
      ...(provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
      workspaceSnapshot,
    ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER),
  });
}

const shouldRetainMissingProviderModels = (provider: ServerProvider): boolean => {
  if (provider.driver === ProviderDriverKind.make("pi")) {
    // Pi auth becomes known only after inventory discovery: empty means unauthenticated; failed/interactive discovery preserves unknown auth and cached models.
    return !(
      provider.installed &&
      (provider.status === "ready" || provider.status === "warning") &&
      provider.auth.status !== "unknown"
    );
  }

  if (provider.driver === ProviderDriverKind.make("acpRegistry")) {
    // Only completed ACP discovery provides nativeSessions and inventory; placeholder probes cannot establish auth for agents without sign-in.
    return !(
      provider.installed &&
      provider.status === "ready" &&
      provider.nativeSessions !== undefined
    );
  }

  if (provider.driver === ProviderDriverKind.make("ohmypi")) {
    // Signing out empties omp's model list, so an unauthenticated answer is as authoritative as a
    // completed discovery; the pending and failed-discovery snapshots must keep cached models.
    return !(
      provider.installed &&
      (provider.auth.status === "unauthenticated" ||
        (provider.status === "ready" && provider.nativeSessions !== undefined))
    );
  }

  if (provider.driver === ProviderDriverKind.make("claudeAgent")) {
    // Claude Code keeps one gateway model cache per Claude home, for one base URL at a time, so a
    // ready probe can omit this instance's gateway models after another instance or a terminal
    // `claude` on a different gateway rewrote that cache.
    return provider.status !== "ready" || provider.modelsIncomplete === true;
  }

  const isAntigravity = provider.driver === ProviderDriverKind.make("antigravity");
  const isCodex = provider.driver === ProviderDriverKind.make("codex");
  const isOpenCode = provider.driver === ProviderDriverKind.make("opencode");
  if (!isAntigravity && !isCodex && !isOpenCode) {
    // Any other driver must report ready only after a completed model listing, or opt out above:
    // a ready list is authoritative, and warning/error probes keep the old models.
    return !(provider.installed && provider.status === "ready");
  }

  if (
    (isAntigravity || isCodex) &&
    (!provider.enabled || provider.auth.status === "unauthenticated")
  ) {
    return false;
  }

  // Antigravity's local health check does not authenticate or discover models.
  const isPendingAntigravityAuthentication =
    isAntigravity && provider.status === "warning" && provider.auth.status === "unknown";
  const isPendingInitialProbe =
    provider.enabled && !provider.installed && provider.status === "warning";
  // A cold OpenCode server can finish its probe as a warning before it lists any models.
  const isIncompleteInstalledProbe =
    provider.installed &&
    (provider.status === "error" || ((isCodex || isOpenCode) && provider.status === "warning"));
  return isPendingAntigravityAuthentication || isPendingInitialProbe || isIncompleteInstalledProbe;
};

const shouldRetainMissingOpenCodeMetadata = (provider: ServerProvider): boolean =>
  provider.driver === ProviderDriverKind.make("opencode") &&
  shouldRetainMissingProviderModels(provider);

const BUNDLED_CLAUDE_MODEL_SLUGS: ReadonlySet<string> = new Set(
  BUNDLED_CLAUDE_MODEL_CATALOG.models
    .filter((entry) => entry.model.isCustom !== true)
    .map((entry) => entry.model.slug),
);

const claudeCatalogSlugsForManifest = (
  manifest: ModelManifest.ModelManifestData,
): ReadonlySet<string> => {
  const activeCatalog = resolveClaudeModelCatalog(
    ModelManifest.resolveProviderCatalog(manifest, ProviderDriverKind.make("claudeAgent")) ??
      undefined,
  );
  const slugs = new Set(BUNDLED_CLAUDE_MODEL_SLUGS);
  for (const entry of activeCatalog.models) {
    if (entry.model.isCustom !== true) {
      slugs.add(entry.model.slug);
    }
  }
  return slugs;
};

const isSameClaudeBackendIdentity = (previous: ServerProvider, next: ServerProvider): boolean => {
  if (
    previous.driver !== ProviderDriverKind.make("claudeAgent") ||
    next.driver !== ProviderDriverKind.make("claudeAgent")
  ) {
    return true;
  }
  if (next.auth.status === "unauthenticated") return false;
  const differs = (a: string | undefined, b: string | undefined) =>
    a !== undefined && b !== undefined && a !== b;
  if (differs(previous.auth.type, next.auth.type)) return false;
  if ((previous.auth.endpoint ?? undefined) !== (next.auth.endpoint ?? undefined)) return false;
  if (differs(previous.auth.email?.toLowerCase(), next.auth.email?.toLowerCase())) return false;
  if (differs(previous.auth.workspaceId, next.auth.workspaceId)) return false;
  const previousFingerprint = getProviderBackendFingerprint(previous);
  const nextFingerprint = getProviderBackendFingerprint(next);
  if (
    previousFingerprint !== undefined &&
    nextFingerprint !== undefined &&
    previousFingerprint !== nextFingerprint
  ) {
    return false;
  }
  const previousSwitchVersion = getProviderAccountSwitchVersion(previous);
  const nextSwitchVersion = getProviderAccountSwitchVersion(next);
  if (
    previousSwitchVersion !== undefined &&
    nextSwitchVersion !== undefined &&
    previousSwitchVersion !== nextSwitchVersion
  ) {
    return false;
  }
  return true;
};

// R40 + R50: Align workspace-invalidation transition detection with client-runtime's `snapshotBasis`
// (covering status, type, endpoint, email, profileId, workspaceId, enabled, and hidden backend
// fingerprint / account switch version across all drivers, while keeping unchanged signed-out
// probes and same-account `label` ticks transition-free).
const workspaceAuthBasisOf = (auth: ServerProvider["auth"]) => ({
  status: auth.status,
  type: auth.type,
  endpoint: auth.endpoint,
  email: auth.email?.toLowerCase(),
  profileId: auth.profileId,
  workspaceId: auth.workspaceId,
});

const workspaceBasisSignatureOf = (provider: ServerProvider, hasNativeUsageLimits: boolean) => ({
  enabled: provider.enabled,
  models: provider.models,
  auth: workspaceAuthBasisOf(provider.auth),
  slashCommands: provider.slashCommands,
  skills: provider.skills,
  hasNativeUsageLimits,
  workspaceRescannedAt: provider.workspaceRescannedAt,
  backendFingerprint: getProviderBackendFingerprint(provider),
  accountSwitchVersion: getProviderAccountSwitchVersion(provider),
});

const hasProviderWorkspaceBasisTransition = (
  previous: ServerProvider,
  next: ServerProvider,
  effectiveAuth: ServerProvider["auth"],
): boolean => {
  const previousFingerprint = getProviderBackendFingerprint(previous);
  const nextFingerprint = getProviderBackendFingerprint(next);
  const backendFingerprintChanged =
    previousFingerprint !== undefined &&
    nextFingerprint !== undefined &&
    previousFingerprint !== nextFingerprint;
  const previousSwitchVersion = getProviderAccountSwitchVersion(previous);
  const nextSwitchVersion = getProviderAccountSwitchVersion(next);
  const accountSwitchVersionChanged =
    previousSwitchVersion !== undefined &&
    nextSwitchVersion !== undefined &&
    previousSwitchVersion !== nextSwitchVersion;
  return (
    previous.enabled !== next.enabled ||
    backendFingerprintChanged ||
    accountSwitchVersionChanged ||
    !Equal.equals(workspaceAuthBasisOf(previous.auth), workspaceAuthBasisOf(effectiveAuth))
  );
};

const mergeProviderModels = (
  provider: ServerProvider,
  previousModels: ReadonlyArray<ServerProvider["models"][number]>,
  nextModels: ReadonlyArray<ServerProvider["models"][number]>,
  options?: {
    readonly activeClaudeCatalogSlugs?: ReadonlySet<string>;
    readonly allowRetention?: boolean;
  },
): ReadonlyArray<ServerProvider["models"][number]> => {
  const allowRetention = options?.allowRetention ?? true;
  const shouldRetainMissingModels = allowRetention && shouldRetainMissingProviderModels(provider);
  const updateRequiredSlugs = new Set(provider.updateRequiredModels?.map((model) => model.slug));
  const unavailableSubProviders = new Set(
    provider.subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [] : [subProvider.name],
    ),
  );
  // S350: For a ready Claude probe with `modelsIncomplete: true` (gateway cache miss), retain
  // previously discovered non-catalog gateway models without re-adding bundled or active-manifest
  // catalog models that the backend explicitly omitted/pruned.
  const isReadyClaude =
    provider.driver === ProviderDriverKind.make("claudeAgent") && provider.status === "ready";
  const excludePrunedClaudeCatalogModels =
    isReadyClaude && provider.modelsIncomplete === true && nextModels.length > 0;
  const claudeCatalogSlugs = options?.activeClaudeCatalogSlugs ?? BUNDLED_CLAUDE_MODEL_SLUGS;
  const retainablePreviousModels = allowRetention
    ? previousModels.filter(
        (model) =>
          !model.isCustom &&
          !updateRequiredSlugs.has(model.slug) &&
          !unavailableSubProviders.has(model.subProvider ?? "") &&
          !(excludePrunedClaudeCatalogModels && claudeCatalogSlugs.has(model.slug)),
      )
    : [];

  if (shouldRetainMissingModels && nextModels.length === 0 && retainablePreviousModels.length > 0) {
    return retainablePreviousModels;
  }

  const previousBySlug = allowRetention
    ? new Map(previousModels.map((model) => [model.slug, model] as const))
    : new Map<string, ServerProvider["models"][number]>();
  const preserveDefault =
    allowRetention &&
    nextModels.length > 0 &&
    !nextModels.some((model) => model.isDefault === true);
  const mergedModels = nextModels.map((model) => {
    const previousModel = previousBySlug.get(model.slug);
    if (!previousModel) {
      return model;
    }
    // Ready Claude probes report authoritative capabilities (including an explicit empty descriptor
    // list when all options were pruned); never overwrite explicit empty descriptors with prior ones.
    const nextHasCapabilities = isReadyClaude
      ? model.capabilities?.optionDescriptors !== undefined
      : hasModelCapabilities(model);
    const retainCapabilities = !nextHasCapabilities && hasModelCapabilities(previousModel);
    const retainDefault = preserveDefault && previousModel.isDefault === true;
    if (!retainCapabilities && !retainDefault) {
      return model;
    }
    const aliases = retainDefault
      ? [...new Set([...(model.aliases ?? []), ...(previousModel.aliases ?? [])])]
      : undefined;
    return {
      ...model,
      ...(retainCapabilities ? { capabilities: previousModel.capabilities } : {}),
      ...(retainDefault
        ? {
            isDefault: true,
            ...(aliases && aliases.length > 0 ? { aliases } : {}),
          }
        : {}),
    };
  });
  const nextSlugs = new Set(nextModels.map((model) => model.slug));
  return shouldRetainMissingModels
    ? [...mergedModels, ...retainablePreviousModels.filter((model) => !nextSlugs.has(model.slug))]
    : mergedModels;
};

/** Antigravity health checks only initialize; preserve previously verified Google auth across restarts. */
const carrySavedAntigravityAccount = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
): Pick<ServerProvider, "auth" | "status"> | undefined => {
  const antigravity = ProviderDriverKind.make("antigravity");
  if (
    nextProvider.driver !== antigravity ||
    previousProvider.driver !== antigravity ||
    !nextProvider.enabled ||
    nextProvider.auth.status !== "unknown" ||
    previousProvider.auth.status !== "authenticated" ||
    (nextProvider.auth.type !== undefined &&
      nextProvider.auth.type !== previousProvider.auth.type) ||
    (!nextProvider.installed && nextProvider.status !== "warning")
  ) {
    return undefined;
  }
  const status =
    nextProvider.installed && nextProvider.status === "warning" ? "ready" : nextProvider.status;
  return { auth: previousProvider.auth, status };
};

/** One failed check after a ready one is often transient, so its retained catalog stays offered. */
const retainsReadyCatalog = (
  previousProvider: ServerProvider,
  nextProvider: ServerProvider,
  status: ServerProvider["status"],
  models: ServerProvider["models"],
): boolean =>
  nextProvider.enabled &&
  nextProvider.installed &&
  (status === "error" || status === "warning") &&
  nextProvider.auth.status !== "unauthenticated" &&
  models.length > 0 &&
  (previousProvider.status === "ready" ||
    // Usage and metadata updates republish the same check.
    (previousProvider.modelsRetained === true &&
      previousProvider.checkedAt === nextProvider.checkedAt));

export const mergeProviderSnapshot = (
  previousProvider: ServerProvider | undefined,
  nextProvider: ServerProvider,
  activeClaudeCatalogSlugs?: ReadonlySet<string>,
): ServerProvider => {
  if (!previousProvider) {
    return nextProvider;
  }
  const savedAccount = carrySavedAntigravityAccount(previousProvider, nextProvider);
  const { message: _uncheckedMessage, ...nextWithoutMessage } = nextProvider;
  const sameClaudeBackend = isSameClaudeBackendIdentity(previousProvider, nextProvider);
  const models = mergeProviderModels(nextProvider, previousProvider.models, nextProvider.models, {
    ...(activeClaudeCatalogSlugs === undefined ? {} : { activeClaudeCatalogSlugs }),
    allowRetention: sameClaudeBackend,
  });
  const effectiveAuth = savedAccount?.auth ?? nextProvider.auth;
  const workspaceBasisChanged = hasProviderWorkspaceBasisTransition(
    previousProvider,
    nextProvider,
    effectiveAuth,
  );
  // Folder catalogs were compared with the old machine catalog or old account/backend identity, so
  // invalidate retained workspace snapshots whenever either changes.
  const previousWorkspaceSnapshots =
    !sameClaudeBackend || workspaceBasisChanged
      ? undefined
      : Equal.equals(models, previousProvider.models)
        ? previousProvider.workspaceSnapshots
        : previousProvider.workspaceSnapshots?.map((snapshot) => ({
            ...snapshot,
            modelsPending: true,
          }));
  const nextWorkspaceSnapshots = nextProvider.workspaceSnapshots;
  const driverWorkspaceSnapshotChanged =
    nextWorkspaceSnapshots !== undefined &&
    nextWorkspaceSnapshots.some((nextRow) => {
      const prevRow = previousWorkspaceSnapshots?.find(
        (candidate) => candidate.cwd === nextRow.cwd,
      );
      return (
        prevRow !== undefined &&
        !(
          Equal.equals(nextRow.skills, prevRow.skills) &&
          Equal.equals(nextRow.models, prevRow.models) &&
          Equal.equals(nextRow.slashCommands, prevRow.slashCommands) &&
          Equal.equals(nextRow.optionDescriptors, prevRow.optionDescriptors) &&
          nextRow.modelsPending === prevRow.modelsPending &&
          nextRow.slashCommandsPending === prevRow.slashCommandsPending
        )
      );
    });
  // A provider reports only folders its own sessions saw, so registry scans of other folders stay.
  const workspaceSnapshots =
    nextWorkspaceSnapshots === undefined ||
    !nextProvider.enabled ||
    nextProvider.auth.status === "unauthenticated" ||
    (!nextProvider.installed && nextProvider.status === "error")
      ? (nextWorkspaceSnapshots ?? previousWorkspaceSnapshots)
      : [
          ...(previousWorkspaceSnapshots ?? []).filter(
            ({ cwd }) => !nextWorkspaceSnapshots.some((snapshot) => snapshot.cwd === cwd),
          ),
          ...nextWorkspaceSnapshots,
        ].slice(-MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER);
  return preserveProviderMeta(nextProvider, {
    ...(savedAccount?.status === "ready" ? nextWithoutMessage : nextProvider),
    ...savedAccount,
    models,
    ...(retainsReadyCatalog(
      previousProvider,
      nextProvider,
      savedAccount?.status ?? nextProvider.status,
      models,
    )
      ? { modelsRetained: true }
      : {}),
    ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
    ...(workspaceBasisChanged || driverWorkspaceSnapshotChanged
      ? {
          workspaceRescannedAt: advanceWorkspaceRescannedAt(
            nextProvider.workspaceRescannedAt ?? previousProvider.workspaceRescannedAt,
            Date.parse(nextProvider.checkedAt),
          ),
        }
      : nextProvider.workspaceRescannedAt === undefined &&
          previousProvider.workspaceRescannedAt !== undefined
        ? { workspaceRescannedAt: previousProvider.workspaceRescannedAt }
        : {}),
    ...(shouldRetainMissingOpenCodeMetadata(nextProvider)
      ? {
          slashCommands:
            nextProvider.slashCommands.length === 0
              ? previousProvider.slashCommands
              : nextProvider.slashCommands,
          skills: nextProvider.skills.length === 0 ? previousProvider.skills : nextProvider.skills,
        }
      : {}),
  });
};

const haveProvidersChanged = (
  previousProviders: ReadonlyArray<ServerProvider>,
  nextProviders: ReadonlyArray<ServerProvider>,
): boolean => !Equal.equals(previousProviders, nextProviders);

const correlateSnapshotWithSource = (
  source: ProviderSnapshotSource,
  snapshot: ServerProvider,
): Effect.Effect<ServerProvider> => {
  if (snapshot.instanceId !== source.instanceId) {
    return Effect.die(
      new Error(
        `Provider snapshot instance mismatch: source '${source.instanceId}' emitted '${snapshot.instanceId}'.`,
      ),
    );
  }
  if (snapshot.driver !== source.driverKind) {
    return Effect.die(
      new Error(
        `Provider snapshot driver mismatch for instance '${source.instanceId}': source '${source.driverKind}' emitted '${snapshot.driver}'.`,
      ),
    );
  }
  return Effect.succeed(snapshot);
};

const snapshotInstanceKey = (provider: ServerProvider): ProviderInstanceId => {
  return provider.instanceId;
};

// Rebuilt instances have new PubSubs; capture their fresh closures instead of a closed source.
const buildSnapshotSource = (instance: ProviderInstance): ProviderSnapshotSource => ({
  instanceId: instance.instanceId,
  driverKind: instance.driverKind,
  getSnapshot: instance.snapshot.getSnapshot,
  refresh: instance.snapshot.refresh,
  streamChanges: instance.snapshot.streamChanges,
});

export const layer = Layer.effect(
  ProviderRegistry,
  Effect.gen(function* () {
    const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const instanceRegistryMutator =
      yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const manifestService = yield* ModelManifest.ModelManifest;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const serviceScope = yield* Effect.scope;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const changesPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ReadonlyArray<ServerProvider>>(),
      PubSub.shutdown,
    );

    const bootInstances = yield* instanceRegistry.listInstances;
    const bootSources = bootInstances.map(buildSnapshotSource);
    const fallbackProviders = yield* loadProviders(bootSources);
    const fallbackByInstance = new Map<ProviderInstanceId, ServerProvider>();
    for (let index = 0; index < fallbackProviders.length; index++) {
      const provider = fallbackProviders[index];
      const source = bootSources[index];
      if (provider === undefined || source === undefined) {
        continue;
      }
      fallbackByInstance.set(source.instanceId, provider);
    }
    // Read after the snapshots: a snapshot read as awaiting is the pre-check placeholder.
    const awaitingBootInstances = new Set<ProviderInstance>();
    for (const instance of bootInstances) {
      if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) {
        awaitingBootInstances.add(instance);
      }
    }

    const bootProviders = yield* Effect.forEach(
      bootSources,
      (source, index) =>
        Effect.gen(function* () {
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: source.instanceId,
          }).pipe(Effect.provideService(Path.Path, path));
          const fallbackProvider = fallbackByInstance.get(source.instanceId);
          if (fallbackProvider === undefined) {
            return undefined;
          }
          // A completed check is seeded by the boot upsert instead, which persists it.
          const placeholder = awaitingBootInstances.has(bootInstances[index]!)
            ? fallbackProvider
            : undefined;
          return yield* readProviderStatusCache(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.flatMap((cachedProvider) => {
              if (cachedProvider === undefined) {
                return Effect.succeed(placeholder);
              }
              const correlation = {
                cachedProvider,
                fallbackProvider,
              } as const;
              if (!isCachedProviderCorrelated(correlation)) {
                return Effect.logWarning("provider status cache identity mismatch, ignoring", {
                  path: filePath,
                  instanceId: source.instanceId,
                  cachedInstanceId: cachedProvider.instanceId ?? null,
                  driver: source.driverKind,
                  cachedDriver: cachedProvider.driver ?? null,
                }).pipe(Effect.as(placeholder));
              }
              return Effect.succeed(hydrateCachedProvider(correlation));
            }),
          );
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((providers) =>
        orderProviderSnapshots(
          providers.filter((provider): provider is ServerProvider => provider !== undefined),
        ),
      ),
    );
    const initialManifest = yield* manifestService.current;
    const classifyCompatibility = (
      provider: ServerProvider,
      manifest: ModelManifest.ModelManifestData,
    ) =>
      preserveProviderMeta(
        provider,
        applyProviderCompatibility(
          provider,
          manifest.compatibility,
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
        ),
      );
    // R50 + R51: Per-boot epoch + monotonic per-instance workspace-basis revision surviving
    // removal/replacement, advancing only on actual workspace-basis transitions (models,
    // auth/backend identity, enabled, machine catalog, workspaceRescannedAt, or instance
    // rebuild/removal) and staying flat on quiet checkedAt/usageLimits/label ticks.
    const workspaceBasisEpoch = `${DateTime.toEpochMillis(yield* DateTime.now)}-${yield* Random.nextIntBetween(0, 2_147_483_647)}-${++nextWorkspaceBasisEpochCounter}`;
    const workspaceBasisRevisionByInstance = new Map<ProviderInstanceId, number>();
    const lastWorkspaceBasisSignatureByInstance = new Map<
      ProviderInstanceId,
      ReturnType<typeof workspaceBasisSignatureOf>
    >();
    const lastSourceOrderByInstance = new Map<
      ProviderInstanceId,
      { readonly token: object; readonly sequence: number }
    >();
    let nextProvidersListSeq = 0;
    const providersListSeq = new WeakMap<ReadonlyArray<ServerProvider>, number>();
    const stampProviderRevisions = (
      providers: ReadonlyArray<ServerProvider>,
    ): ReadonlyArray<ServerProvider> => {
      const stamped = providers.map((provider) => {
        const key = snapshotInstanceKey(provider);
        const signature = workspaceBasisSignatureOf(
          provider,
          hasProviderUsageLimits(provider, providers, []),
        );
        const prevRev = workspaceBasisRevisionByInstance.get(key);
        const prevSig = lastWorkspaceBasisSignatureByInstance.get(key);
        const nextRev =
          prevRev === undefined
            ? 1
            : prevSig === undefined || !Equal.equals(prevSig, signature)
              ? prevRev + 1
              : prevRev;
        if (prevRev !== nextRev || prevSig === undefined) {
          workspaceBasisRevisionByInstance.set(key, nextRev);
          lastWorkspaceBasisSignatureByInstance.set(key, signature);
        }
        return provider.workspaceBasisRevision === nextRev &&
          provider.workspaceBasisEpoch === workspaceBasisEpoch
          ? provider
          : preserveProviderMeta(provider, {
              ...provider,
              workspaceBasisEpoch,
              workspaceBasisRevision: nextRev,
            });
      });
      providersListSeq.set(stamped, ++nextProvidersListSeq);
      return stamped;
    };
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      stampProviderRevisions(
        bootProviders.map((provider) => classifyCompatibility(provider, initialManifest)),
      ),
    );
    const workspaceRefreshesRef = yield* Ref.make<
      ReadonlyMap<
        ProviderInstance,
        ReadonlyMap<
          string,
          {
            readonly token: Deferred.Deferred<boolean>;
            readonly effectiveScanCwd: string;
            readonly basisGeneration: number;
            readonly invalidated?: boolean;
            readonly rescanJoined?: boolean;
          }
        >
      >
    >(new Map());
    // R40 + R43 + R45 + R46: Keep all per-row metadata (owner, monotonic publicationId, producer
    // scanCwd/resolver, provenanceKey, and verified workspace models) solely in a WeakMap keyed by
    // the published row object itself so metadata never outlives row eviction and pending rows
    // retain full provenance/scanCwd/model tracking across machine-only `modelsPending` clones.
    let nextWorkspaceRowPublicationId = 0;
    const workspaceRowMeta = new WeakMap<
      NonNullable<ServerProvider["workspaceSnapshots"]>[number],
      {
        readonly owner: ProviderInstance;
        readonly publicationId: number;
        readonly scanCwd?: string;
        readonly resolveScanCwd?: () => Effect.Effect<string | null>;
        readonly provenanceKey?: string;
        readonly verifiedModels?: ReadonlyArray<ServerProvider["models"][number]>;
      }
    >();
    const tagWorkspaceRowsOwner = (provider: ServerProvider, owner: ProviderInstance) => {
      for (const row of provider.workspaceSnapshots ?? []) {
        if (!workspaceRowMeta.has(row)) {
          workspaceRowMeta.set(row, { owner, publicationId: ++nextWorkspaceRowPublicationId });
        }
      }
    };
    const filterForeignWorkspaceRow = (
      list: ReadonlyArray<ServerProvider>,
      instanceId: ProviderInstanceId,
      cwd: string,
      owner: ProviderInstance | undefined,
      expectedScanCwd?: string,
    ): ReadonlyArray<ServerProvider> =>
      list.map((candidate) => {
        if (candidate.instanceId !== instanceId) return candidate;
        const row = candidate.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        if (row === undefined) return candidate;
        const meta = workspaceRowMeta.get(row);
        const ownerMismatch = owner === undefined || meta?.owner !== owner;
        const scanCwdMismatch = expectedScanCwd !== undefined && meta?.scanCwd !== expectedScanCwd;
        return ownerMismatch || scanCwdMismatch
          ? dropProviderWorkspaceSnapshot(candidate, cwd)
          : candidate;
      });
    for (let index = 0; index < bootInstances.length; index++) {
      const bootInstance = bootInstances[index];
      const bootProvider = bootProviders.find(
        (candidate) => candidate.instanceId === bootInstance?.instanceId,
      );
      if (bootInstance !== undefined && bootProvider !== undefined) {
        tagWorkspaceRowsOwner(bootProvider, bootInstance);
      }
      const fallbackProvider = fallbackProviders[index];
      if (bootInstance !== undefined && fallbackProvider !== undefined) {
        tagWorkspaceRowsOwner(fallbackProvider, bootInstance);
      }
    }
    const workspaceRescans = yield* Queue.unbounded<{
      readonly instance: ProviderInstance;
      readonly cwd: string;
    }>();
    const maintenanceActionStatesRef = yield* Ref.make<
      ReadonlyMap<
        ProviderInstanceId,
        { readonly update?: ServerProviderUpdateState; readonly targetVersion?: string | undefined }
      >
    >(new Map());

    const liveSubsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ProviderInstance>>(
      new Map(),
    );
    const retiredInstances = new WeakSet<ProviderInstance>();
    // R39: Carry monotonic `workspaceRescannedAt` stamps across instance remove/re-add so
    // `ws.ts` debouncing cannot coalesce `A -> absent -> A` into an unchanged client basis.
    const lastWorkspaceRescannedAtByInstance = new Map<
      ProviderInstanceId,
      NonNullable<ServerProvider["workspaceRescannedAt"]>
    >();
    // R41: Monotonic per-instance auth-basis generation so a scan started under auth/profile A
    // can never be joined by a B-era request or publish into B's cache on the same live instance.
    let workspaceBasisGenerationCounter = 0;
    const workspaceBasisGenerations = new Map<ProviderInstanceId, number>();
    const currentWorkspaceBasisGeneration = (instanceId: ProviderInstanceId): number =>
      workspaceBasisGenerations.get(instanceId) ?? 0;
    const bumpWorkspaceBasisGeneration = (instanceId: ProviderInstanceId): number => {
      const next = ++workspaceBasisGenerationCounter;
      workspaceBasisGenerations.set(instanceId, next);
      return next;
    };
    const isAuthoritativeInstanceSync = (
      instanceId: ProviderInstanceId,
      candidate: ProviderInstance,
    ): boolean => {
      if (retiredInstances.has(candidate)) return false;
      if (instanceRegistry.isCurrentInstanceSync !== undefined) {
        return instanceRegistry.isCurrentInstanceSync(instanceId, candidate);
      }
      return true;
    };
    const syncSemaphore = yield* Semaphore.make(1);

    const persistProvider = Effect.fn("ProviderRegistry.persistProvider")(function* (
      provider: ServerProvider,
    ) {
      const key = snapshotInstanceKey(provider);
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir: config.providerStatusCacheDir,
        instanceId: key,
      }).pipe(Effect.provideService(Path.Path, path));
      const {
        workspaceSnapshots: _workspaceSnapshots,
        workspaceRescannedAt: _workspaceRescannedAt,
        workspaceBasisEpoch: _workspaceBasisEpoch,
        workspaceBasisRevision: _workspaceBasisRevision,
        ...machineProvider
      } = provider;
      yield* writeProviderStatusCache({ filePath, provider: machineProvider }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.tapError(Effect.logError),
        Effect.ignore,
      );
    });

    const applyProviderUpdateState = Effect.fn("applyProviderUpdateState")(function* (
      provider: ServerProvider,
    ) {
      const maintenanceActionStates = yield* Ref.get(maintenanceActionStatesRef);
      const updateState = maintenanceActionStates.get(provider.instanceId)?.update;
      if (!updateState) {
        if (provider.updateState === undefined) return provider;
        const { updateState: _updateState, ...providerWithoutUpdateState } = provider;
        return preserveProviderMeta(provider, providerWithoutUpdateState);
      }
      return preserveProviderMeta(provider, {
        ...provider,
        updateState,
      });
    });

    const upsertProviders = Effect.fn("upsertProviders")(function* (
      nextProviders: ReadonlyArray<ServerProvider>,
      options?: {
        readonly publish?: boolean;
        readonly persist?: boolean;
        readonly replace?: boolean;
        readonly owner?: ProviderInstance;
      },
    ) {
      const manifest = yield* manifestService.current;
      const nextProvidersWithUpdateState = yield* Effect.forEach(
        nextProviders,
        applyProviderUpdateState,
        {
          concurrency: "unbounded",
        },
      );
      const [previousProviders, providers, providersToPersist] = yield* Ref.modify(
        providersRef,
        (previousProviders) => {
          const mergedProviders = new Map(
            previousProviders.map((provider) => [snapshotInstanceKey(provider), provider] as const),
          );
          const updatedKeys = new Set<ProviderInstanceId>();

          const activeClaudeCatalogSlugs = claudeCatalogSlugsForManifest(manifest);
          for (const provider of nextProvidersWithUpdateState) {
            const key = snapshotInstanceKey(provider);
            // R52: Recheck authoritative instance ownership INSIDE `Ref.modify` so a retired
            // instance's in-flight upsert can never overwrite a replacement with a different token.
            if (options?.owner !== undefined && !isAuthoritativeInstanceSync(key, options.owner)) {
              continue;
            }
            // R51: Enforce monotonic per-source publication order so an out-of-order PubSub
            // delivery from a managed provider (e.g. usage tick committed before an account switch
            // but published after it) can never overwrite newer state or bump workspaceBasisRevision.
            const incomingOrder = getProviderSourceOrder(provider);
            const committedOrder = lastSourceOrderByInstance.get(key);
            if (
              incomingOrder !== undefined &&
              committedOrder !== undefined &&
              incomingOrder.token === committedOrder.token &&
              incomingOrder.sequence < committedOrder.sequence
            ) {
              continue;
            }
            if (incomingOrder !== undefined) {
              lastSourceOrderByInstance.set(key, incomingOrder);
            }
            updatedKeys.add(key);
            const previous = mergedProviders.get(key);
            const merged =
              options?.replace === true
                ? provider
                : mergeProviderSnapshot(previous, provider, activeClaudeCatalogSlugs);
            if (
              previous !== undefined &&
              hasProviderWorkspaceBasisTransition(previous, merged, merged.auth)
            ) {
              bumpWorkspaceBasisGeneration(key);
            }
            let mergedWithPreservedRows = merged;
            if (options?.replace !== true && previous?.workspaceSnapshots !== undefined) {
              const incomingCwds = new Set(
                provider.workspaceSnapshots?.map((snapshot) => snapshot.cwd) ?? [],
              );
              let remappedAnyRow = false;
              const remappedSnapshots = merged.workspaceSnapshots?.map((row) => {
                if (workspaceRowMeta.has(row) || incomingCwds.has(row.cwd)) return row;
                const prevRow = previous.workspaceSnapshots?.find(
                  (candidate) => candidate.cwd === row.cwd,
                );
                const prevMeta = prevRow === undefined ? undefined : workspaceRowMeta.get(prevRow);
                if (prevMeta === undefined) return row;
                // R46: If a verified workspace model list matched the OLD machine catalog (and was
                // compacted to `models: undefined`), materialize it explicitly when the machine
                // catalog changes so the workspace never leaks newly added machine models.
                const nextRow =
                  row.models === undefined &&
                  prevMeta.verifiedModels !== undefined &&
                  !Equal.equals(prevMeta.verifiedModels, merged.models)
                    ? { ...row, models: prevMeta.verifiedModels }
                    : row;
                if (nextRow !== row) remappedAnyRow = true;
                workspaceRowMeta.set(nextRow, prevMeta);
                return nextRow;
              });
              if (remappedAnyRow && remappedSnapshots !== undefined) {
                mergedWithPreservedRows = preserveProviderMeta(merged, {
                  ...merged,
                  workspaceSnapshots: remappedSnapshots,
                });
              }
            }
            const carriedStamp = lastWorkspaceRescannedAtByInstance.get(key);
            const mergedWithStamp =
              carriedStamp !== undefined &&
              (mergedWithPreservedRows.workspaceRescannedAt === undefined ||
                Date.parse(mergedWithPreservedRows.workspaceRescannedAt) < Date.parse(carriedStamp))
                ? preserveProviderMeta(mergedWithPreservedRows, {
                    ...mergedWithPreservedRows,
                    workspaceRescannedAt: carriedStamp,
                  })
                : mergedWithPreservedRows;
            if (mergedWithStamp.workspaceRescannedAt !== undefined) {
              lastWorkspaceRescannedAtByInstance.set(key, mergedWithStamp.workspaceRescannedAt);
            }
            mergedProviders.set(key, mergedWithStamp);
          }

          const providers = stampProviderRevisions(
            orderProviderSnapshots(
              [...mergedProviders.values()].map((provider) =>
                classifyCompatibility(provider, manifest),
              ),
            ),
          );
          const providersToPersist = providers.filter((provider) =>
            updatedKeys.has(snapshotInstanceKey(provider)),
          );
          return [[previousProviders, providers, providersToPersist] as const, providers];
        },
      );

      if (haveProvidersChanged(previousProviders, providers)) {
        if (options?.persist !== false) {
          yield* Effect.forEach(providersToPersist, persistProvider, {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (options?.publish !== false) {
          // A newer upsert may have committed and published during the cache write; never republish an older array.
          yield* PubSub.publish(changesPubSub, yield* Ref.get(providersRef));
        }
      }

      return providers;
    });

    const compatibilityRefreshRunning = yield* Ref.make(false);
    // Reclassify the current model after fetch; republishing the old probe could overwrite newer health results.
    const refreshCompatibility = Effect.gen(function* () {
      if (!(yield* Ref.getAndSet(compatibilityRefreshRunning, true))) {
        yield* manifestService.refresh.pipe(
          Effect.andThen(upsertProviders([], { persist: false })),
          Effect.ensuring(Ref.set(compatibilityRefreshRunning, false)),
          Effect.forkIn(serviceScope),
        );
      }
    });
    const syncProvider = Effect.fn("syncProvider")(function* (
      provider: ServerProvider,
      options?: {
        readonly publish?: boolean;
        readonly owner?: ProviderInstance;
      },
    ) {
      // Latest-version status cannot resolve a failed recommended-version install.
      if (provider.versionAdvisory?.status === "current") {
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const action = previous.get(provider.instanceId);
          if (
            action?.targetVersion !== undefined ||
            (action?.update?.status !== "unchanged" && action?.update?.status !== "failed")
          ) {
            return previous;
          }
          const next = new Map(previous);
          next.delete(provider.instanceId);
          return next;
        });
      }
      const providers = yield* upsertProviders([provider], options);
      yield* refreshCompatibility;
      return providers;
    });

    const setProviderMaintenanceActionState = Effect.fn("setProviderMaintenanceActionState")(
      function* (input: {
        readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
        readonly action: "update";
        readonly state: ServerProviderUpdateState | null;
        readonly targetVersion?: string | undefined;
      }) {
        const targetIds = new Set(input.instanceIds);
        if (targetIds.size === 0) {
          return yield* Ref.get(providersRef);
        }
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of targetIds) {
            if (input.state === null || input.state.status === "idle") {
              next.delete(instanceId);
            } else {
              next.set(instanceId, { update: input.state, targetVersion: input.targetVersion });
            }
          }
          return next;
        });

        const maintenanceStates = yield* Ref.get(maintenanceActionStatesRef);
        // R47: Apply `updateState` atomically to the live provider rows in `providersRef` instead
        // of recapturing and upserting a stale snapshot that could overwrite a concurrent workspace scan.
        return yield* updateProviders((currentProviders) =>
          currentProviders.map((candidate) => {
            if (!targetIds.has(candidate.instanceId)) return candidate;
            const updateState = maintenanceStates.get(candidate.instanceId)?.update;
            if (!updateState) {
              if (candidate.updateState === undefined) return candidate;
              const { updateState: _updateState, ...providerWithoutUpdateState } = candidate;
              return preserveProviderMeta(candidate, providerWithoutUpdateState);
            }
            return Equal.equals(candidate.updateState, updateState)
              ? candidate
              : preserveProviderMeta(candidate, { ...candidate, updateState });
          }),
        );
      },
    );

    const isCurrentInstance = (instance: ProviderInstance) =>
      instanceRegistry
        .getInstance(instance.instanceId)
        .pipe(Effect.map((current) => current === instance));

    const refreshOneSource = Effect.fn("refreshOneSource")(function* (instance: ProviderInstance) {
      const providerSource = buildSnapshotSource(instance);
      // Enrichment can publish a newer snapshot before refresh returns its pre-enrichment probe.
      const probe = yield* providerSource.refresh.pipe(
        Effect.andThen(providerSource.getSnapshot),
        Effect.exit,
      );
      // Settings can replace or remove the instance mid-probe; its late result or failure is stale.
      if (!(yield* isCurrentInstance(instance))) {
        return yield* Ref.get(providersRef);
      }
      const nextProvider = yield* probe;
      return yield* correlateSnapshotWithSource(providerSource, nextProvider).pipe(
        Effect.tap((correlated) => Effect.sync(() => tagWorkspaceRowsOwner(correlated, instance))),
        Effect.flatMap((correlated) => syncProvider(correlated, { owner: instance })),
      );
    });

    type RefreshAllCompletion = Deferred.Deferred<ReadonlyArray<ServerProvider>>;
    // A refresh is how a user asks T3 to see a CLI installed since launch; a burst shares one probe.
    // Drivers copy the environment when built, so instances still missing their CLI are rebuilt
    // on the new PATH. They cannot have live sessions, and installed ones keep theirs.
    // Compared with the last PATH seen here, since other features re-read the login shell too.
    const hostEnvironment = yield* HostProcess.Environment;
    const readHostPath = () => hostEnvironment.PATH ?? hostEnvironment.Path ?? hostEnvironment.path;
    const lastHostPathRef = yield* Ref.make(readHostPath());
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const refreshHostPath = yield* refreshWindowsPath().pipe(
      Effect.andThen(refreshPathFromLoginShell()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.andThen(
        Effect.suspend(() => {
          const path = readHostPath();
          return Ref.getAndSet(lastHostPathRef, path).pipe(Effect.map((last) => last !== path));
        }),
      ),
      Effect.flatMap((changed) =>
        changed
          ? Ref.get(providersRef).pipe(
              Effect.flatMap((providers) =>
                instanceRegistryMutator.rebuild(
                  providers
                    .filter((provider) => provider.enabled && !provider.installed)
                    .map((provider) => provider.instanceId),
                ),
              ),
            )
          : Effect.void,
      ),
      Effect.cachedWithTTL(Duration.seconds(10)),
    );
    const cacheGenerationRef = yield* Ref.make(0);
    const refreshAllInFlightRef = yield* Ref.make<
      Option.Option<{ readonly completion: RefreshAllCompletion; readonly generation: number }>
    >(Option.none());

    // What the last full pass could see; a later manifest fetch does not reach providers by itself.
    const probedManifestUpdatedAt = yield* Ref.make(initialManifest.updatedAt);

    const refreshAll = Effect.fn("refreshAll")(function* () {
      yield* refreshHostPath;
      const targetGeneration = yield* Ref.get(cacheGenerationRef);
      while (true) {
        const currentGeneration = yield* Ref.get(cacheGenerationRef);
        const claimed = yield* Ref.modify(
          refreshAllInFlightRef,
          (
            inFlight,
          ): readonly [
            {
              readonly kind: "owner" | "join" | "wait-stale";
              readonly completion: RefreshAllCompletion;
            },
            Option.Option<{
              readonly completion: RefreshAllCompletion;
              readonly generation: number;
            }>,
          ] => {
            if (Option.isSome(inFlight)) {
              return [
                {
                  kind: inFlight.value.generation >= targetGeneration ? "join" : "wait-stale",
                  completion: inFlight.value.completion,
                },
                inFlight,
              ];
            }
            const completion = Deferred.makeUnsafe<ReadonlyArray<ServerProvider>>();
            return [
              { kind: "owner", completion },
              Option.some({ completion, generation: currentGeneration }),
            ];
          },
        );
        if (claimed.kind === "wait-stale") {
          // A pass started before `invalidateModelCaches` may have already read stale caches.
          // Wait for it to finish, then start or join a fresh pass for `targetGeneration`.
          yield* Deferred.await(claimed.completion).pipe(Effect.catchDefect(() => Effect.void));
          continue;
        }
        if (claimed.kind === "owner") {
          // Detach shared passes so the first caller's interruption cannot cancel other callers' work.
          // Syncing first keeps a refresh right after a rebuild from probing the replaced instance.
          yield* manifestService.current.pipe(
            Effect.flatMap(({ updatedAt }) =>
              syncLiveSourcesAndContinue.pipe(
                Effect.andThen(Ref.get(liveSubsRef)),
                Effect.flatMap((instances) =>
                  Effect.forEach(instances.values(), (instance) => refreshOneSource(instance), {
                    concurrency: "unbounded",
                    discard: true,
                  }),
                ),
                Effect.andThen(Ref.get(providersRef)),
                Effect.tap(() => Ref.set(probedManifestUpdatedAt, updatedAt)),
              ),
            ),
            Effect.onExit((exit) =>
              Ref.update(refreshAllInFlightRef, (current) =>
                Option.isSome(current) && current.value.completion === claimed.completion
                  ? Option.none()
                  : current,
              ).pipe(Effect.andThen(Deferred.done(claimed.completion, exit))),
            ),
            Effect.forkDetach,
          );
        }
        return yield* Deferred.await(claimed.completion);
      }
    });

    const refresh = Effect.fn("refresh")(function* (provider?: ProviderDriverKind) {
      if (provider === undefined) {
        return yield* refreshAll();
      }
      return yield* refreshInstance(defaultInstanceIdForDriver(provider));
    });

    const refreshInstance = Effect.fn("refreshInstance")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* refreshHostPath;
      yield* syncLiveSourcesAndContinue;
      const instance = (yield* Ref.get(liveSubsRef)).get(instanceId);
      if (!instance) {
        return yield* Ref.get(providersRef);
      }
      return yield* refreshOneSource(instance);
    });

    const reloadSecretsAndRefresh = Effect.fn("reloadSecretsAndRefresh")(function* (
      instanceId?: ProviderInstanceId,
    ) {
      yield* instanceRegistryMutator.reloadSecrets(instanceId);
      return yield* instanceId === undefined ? refresh() : refreshInstance(instanceId);
    });

    // Only instances whose CLI was not found are rebuilt; installed ones may have live sessions.
    const rebuildMissingAndRefresh = Effect.fn("rebuildMissingAndRefresh")(function* () {
      const instances = yield* instanceRegistry.listInstances;
      yield* refresh().pipe(Effect.catchCause(recoverRefreshFailure));
      const missing = yield* Effect.filter(instances, (instance) =>
        Effect.gen(function* () {
          // ACP also reports installed:false for setup states unrelated to executable discovery.
          if (
            !instance.enabled ||
            instance.driverKind === "acpRegistry" ||
            !(yield* isCurrentInstance(instance))
          )
            return false;
          const snapshot = yield* instance.snapshot.getSnapshot;
          return !snapshot.installed;
        }),
      );
      if (missing.length === 0) return yield* Ref.get(providersRef);
      yield* instanceRegistryMutator.rebuild(missing.map((instance) => instance.instanceId));
      // A shared pass already in flight may hold the retired instances, so probe each rebuilt one.
      yield* Effect.forEach(
        missing,
        (instance) =>
          refreshInstance(instance.instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
        { concurrency: "unbounded", discard: true },
      );
      return yield* Ref.get(providersRef);
    });

    const applySecretAndRefresh = Effect.fn("applySecretAndRefresh")(function* (
      reference: SecretReference,
      value: string,
    ) {
      const instanceIds = yield* instanceRegistryMutator.applySecret(reference, value);
      yield* Effect.forEach(instanceIds, refreshInstance, { discard: true });
      return yield* Ref.get(providersRef);
    });

    const refreshAfterUpdate = Effect.fn("refreshAfterUpdate")(function* (
      provider: ProviderDriverKind,
      selectedInstanceId: ProviderInstanceId,
    ) {
      yield* manifestService.forceRefresh;
      const instances = (yield* instanceRegistry.listInstances).filter(
        (instance) =>
          instance.driverKind === provider &&
          (instance.enabled || instance.instanceId === selectedInstanceId),
      );
      const failedInstances = new Set<ProviderInstanceId>();
      const recoverInstanceFailure = Effect.fn("recoverPostUpdateRefreshFailure")(function* (
        instance: ProviderInstance,
        cause: Cause.Cause<unknown>,
      ) {
        if (Cause.hasInterruptsOnly(cause)) {
          return yield* Effect.interrupt;
        }
        yield* Effect.logError("provider post-update refresh failed", {
          instanceId: instance.instanceId,
          cause: Cause.pretty(cause),
        });
        failedInstances.add(instance.instanceId);
        // R53: Never let a retired instance's post-update failure overwrite a live replacement.
        if (!(yield* isCurrentInstance(instance))) {
          return yield* Ref.get(providersRef);
        }
        // A cached ready snapshot cannot verify a successful update.
        return yield* updateProviders((providers) =>
          providers.map((candidate) =>
            candidate.instanceId === instance.instanceId &&
            isAuthoritativeInstanceSync(instance.instanceId, instance)
              ? preserveProviderMeta(candidate, {
                  ...candidate,
                  status: "error",
                  message: "Provider refresh failed after update.",
                })
              : candidate,
          ),
        );
      });
      // Instances can share the replaced service, so none may invalidate before it restarts.
      const selectedInstance = instances.find(
        (instance) => instance.instanceId === selectedInstanceId,
      );
      if (selectedInstance?.afterUpdate !== undefined) {
        // The probe below reports what is running, so a failed hook needs no status of its own.
        yield* selectedInstance.afterUpdate.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("provider post-update hook failed", {
                  instanceId: selectedInstance.instanceId,
                  cause: Cause.pretty(cause),
                }),
          ),
        );
      }
      // Accounts can share an installation, but discovery must use each
      // instance's own executable, environment, and credentials.
      yield* Effect.forEach(
        instances,
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }).pipe(Effect.catchCause((cause) => recoverInstanceFailure(instance, cause))),
        { concurrency: "unbounded", discard: true },
      );
      yield* Effect.forEach(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        (instance) =>
          refreshOneSource(instance).pipe(
            Effect.catchCause((cause) => recoverInstanceFailure(instance, cause)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      // A replaced instance's cached row did not come from this pass's probe.
      const refreshedInstances = yield* Effect.filter(
        instances.filter((instance) => !failedInstances.has(instance.instanceId)),
        isCurrentInstance,
      );
      const refreshedInstanceIds = new Set(
        refreshedInstances.map((instance) => instance.instanceId),
      );
      return (yield* Ref.get(providersRef)).filter((candidate) =>
        refreshedInstanceIds.has(candidate.instanceId),
      );
    });

    const getProviderMaintenanceCapabilitiesForInstance = Effect.fn(
      "getProviderMaintenanceCapabilitiesForInstance",
    )(function* (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) {
      // liveSubsRef trails reconciliation and could run a retired instance's command; read the registry.
      const instance = yield* instanceRegistry.getInstance(instanceId);
      if (!instance || instance.driverKind !== provider) {
        return makeManualProviderMaintenanceCapabilities(provider);
      }
      return yield* instance.snapshot.resolveMaintenance(options);
    });

    const syncLiveSources = syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* instanceRegistry.listInstances;
        const unavailableProviders = yield* instanceRegistry.listUnavailable;
        const nextByInstance = new Map<ProviderInstanceId, ProviderInstance>(
          instances.map((instance) => [instance.instanceId, instance] as const),
        );
        const knownInstanceIds = new Set<ProviderInstanceId>(nextByInstance.keys());
        for (const provider of unavailableProviders) {
          knownInstanceIds.add(snapshotInstanceKey(provider));
        }
        const previousSubs = yield* Ref.get(liveSubsRef);

        const carriedOver = new Map<ProviderInstanceId, ProviderInstance>();
        for (const [instanceId, previousInstance] of previousSubs) {
          const nextInstance = nextByInstance.get(instanceId);
          if (nextInstance !== undefined && nextInstance === previousInstance) {
            carriedOver.set(instanceId, previousInstance);
          }
        }

        const newlyAdded: Array<readonly [ProviderInstanceId, ProviderInstance]> = [];
        for (const [instanceId, instance] of nextByInstance) {
          if (carriedOver.has(instanceId)) {
            continue;
          }
          newlyAdded.push([instanceId, instance] as const);
        }

        const retiredPreviousInstances: Array<ProviderInstance> = [];
        for (const [instanceId, previousInstance] of previousSubs) {
          if (!carriedOver.has(instanceId)) {
            retiredPreviousInstances.push(previousInstance);
          }
        }
        const rebuiltInstanceIds = new Set(
          newlyAdded
            .map(([instanceId]) => instanceId)
            .filter((instanceId) => previousSubs.has(instanceId)),
        );
        if (rebuiltInstanceIds.size > 0 || retiredPreviousInstances.length > 0) {
          const rebuiltAtMs = DateTime.toEpochMillis(yield* DateTime.now);
          const [previousProviders, providers] = yield* Ref.modify(
            providersRef,
            (previousProviders) => {
              // R38: Mark replaced/removed instances retired inside the atomic `providersRef`
              // mutation so in-flight workspace scans validate ownership at the point of mutation.
              for (const retired of retiredPreviousInstances) {
                retiredInstances.add(retired);
              }
              if (rebuiltInstanceIds.size === 0) {
                return [[previousProviders, previousProviders] as const, previousProviders];
              }
              const providers = stampProviderRevisions(
                previousProviders.map((provider) => {
                  if (!rebuiltInstanceIds.has(provider.instanceId)) return provider;
                  const nextOwner = nextByInstance.get(provider.instanceId);
                  const retainedOwnRows =
                    nextOwner === undefined
                      ? undefined
                      : provider.workspaceSnapshots?.filter(
                          (row) => workspaceRowMeta.get(row)?.owner === nextOwner,
                        );
                  const { workspaceSnapshots: _workspaceSnapshots, ...machineSnapshot } = provider;
                  // R37 + R39 + R50: Always stamp `workspaceRescannedAt` and advance the
                  // workspace-basis revision on instance replacement (even if old rows were
                  // evicted) and record it so `ws.ts` debounce cannot coalesce it away.
                  const nextStamp = advanceWorkspaceRescannedAt(
                    provider.workspaceRescannedAt ??
                      lastWorkspaceRescannedAtByInstance.get(provider.instanceId),
                    rebuiltAtMs,
                  );
                  lastWorkspaceRescannedAtByInstance.set(provider.instanceId, nextStamp);
                  lastWorkspaceBasisSignatureByInstance.delete(provider.instanceId);
                  lastSourceOrderByInstance.delete(provider.instanceId);
                  bumpWorkspaceBasisGeneration(provider.instanceId);
                  return preserveProviderMeta(provider, {
                    ...machineSnapshot,
                    ...(retainedOwnRows !== undefined && retainedOwnRows.length > 0
                      ? { workspaceSnapshots: retainedOwnRows }
                      : {}),
                    workspaceRescannedAt: nextStamp,
                  });
                }),
              );
              return [[previousProviders, providers] as const, providers];
            },
          );
          if (haveProvidersChanged(previousProviders, providers)) {
            yield* PubSub.publish(changesPubSub, providers);
          }
        }

        // Subscribe before reading so a probe completing mid-sync is observed by at least one path.
        for (const [, instance] of newlyAdded) {
          const source = buildSnapshotSource(instance);
          yield* Stream.runForEach(source.streamChanges, (provider) =>
            isAuthoritativeInstanceSync(instance.instanceId, instance)
              ? correlateSnapshotWithSource(source, provider).pipe(
                  Effect.tap((correlated) =>
                    Effect.sync(() => tagWorkspaceRowsOwner(correlated, instance)),
                  ),
                  Effect.flatMap((correlated) => syncProvider(correlated, { owner: instance })),
                )
              : Effect.void,
          ).pipe(Effect.forkScoped);
          if (instance.workspaceRescans) {
            yield* Stream.runForEach(instance.workspaceRescans, (cwd) =>
              Queue.offer(workspaceRescans, { instance, cwd }),
            ).pipe(Effect.forkScoped);
          }
        }
        yield* Effect.yieldNow;

        yield* Effect.forEach(
          newlyAdded,
          ([, instance]) =>
            Effect.gen(function* () {
              const source = buildSnapshotSource(instance);
              const provider = yield* source.getSnapshot;
              // Boot shows the cached status until this instance's first check publishes a result.
              if (
                awaitingBootInstances.has(instance) &&
                (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false))
              ) {
                return yield* refreshCompatibility;
              }
              yield* correlateSnapshotWithSource(source, provider).pipe(
                Effect.tap((correlated) =>
                  Effect.sync(() => tagWorkspaceRowsOwner(correlated, instance)),
                ),
                Effect.flatMap((correlated) => syncProvider(correlated, { owner: instance })),
              );
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        // A rename keeps the instance live, so its new label only arrives from a fresh read.
        const published = new Map(
          (yield* Ref.get(providersRef)).map((provider) => [provider.instanceId, provider]),
        );
        yield* Effect.forEach(
          carriedOver.values(),
          (instance) =>
            Effect.gen(function* () {
              // Its first check publishes the new label anyway; the placeholder must not replace the cache.
              if (yield* instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false)) return;
              const provider = yield* instance.snapshot.getSnapshot;
              const previous = published.get(instance.instanceId);
              if (
                previous?.displayName !== provider.displayName ||
                previous?.accentColor !== provider.accentColor
              ) {
                tagWorkspaceRowsOwner(provider, instance);
                yield* syncProvider(provider, { owner: instance });
              }
            }).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: "unbounded", discard: true },
        );
        // R53: Re-read current registry inventory before committing unavailable placeholders or
        // pruning removed rows so a stale reconciliation pass cannot clobber a concurrently added
        // or recovered instance.
        const latestInstances = yield* instanceRegistry.listInstances;
        const latestUnavailable = yield* instanceRegistry.listUnavailable;
        const latestLiveIds = new Set(latestInstances.map((instance) => instance.instanceId));
        const latestUnavailableIds = new Set(
          latestUnavailable.map((provider) => snapshotInstanceKey(provider)),
        );
        const stillUnavailableProviders = unavailableProviders.filter((provider) => {
          const key = snapshotInstanceKey(provider);
          return latestUnavailableIds.has(key) && !latestLiveIds.has(key);
        });
        yield* upsertProviders(stillUnavailableProviders, {
          persist: false,
          replace: true,
        });

        const nextSubs = new Map(carriedOver);
        for (const [instanceId, instance] of newlyAdded) {
          nextSubs.set(instanceId, instance);
        }
        yield* Ref.set(liveSubsRef, nextSubs);

        const effectiveKnownInstanceIds = new Set<string>([
          ...knownInstanceIds,
          ...latestLiveIds,
          ...latestUnavailableIds,
        ]);
        const removedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
        const [previousProviders, providers] = yield* Ref.modify(
          providersRef,
          (previousProviders) => {
            for (const provider of previousProviders) {
              const key = snapshotInstanceKey(provider);
              if (!effectiveKnownInstanceIds.has(key)) {
                lastWorkspaceRescannedAtByInstance.set(
                  key,
                  advanceWorkspaceRescannedAt(
                    provider.workspaceRescannedAt ?? lastWorkspaceRescannedAtByInstance.get(key),
                    removedAtMs,
                  ),
                );
                lastWorkspaceBasisSignatureByInstance.delete(key);
                lastSourceOrderByInstance.delete(key);
                workspaceBasisRevisionByInstance.set(
                  key,
                  (workspaceBasisRevisionByInstance.get(key) ?? 0) + 1,
                );
                bumpWorkspaceBasisGeneration(key);
              }
            }
            const providers = stampProviderRevisions(
              orderProviderSnapshots(
                previousProviders.filter((provider) =>
                  effectiveKnownInstanceIds.has(snapshotInstanceKey(provider)),
                ),
              ),
            );
            return [[previousProviders, providers] as const, providers];
          },
        );
        if (haveProvidersChanged(previousProviders, providers)) {
          yield* PubSub.publish(changesPubSub, providers);
        }
        yield* Ref.update(maintenanceActionStatesRef, (previous) => {
          const next = new Map(previous);
          for (const instanceId of previous.keys()) {
            if (!effectiveKnownInstanceIds.has(instanceId)) {
              next.delete(instanceId);
            }
          }
          return next;
        });
      }),
    );
    const syncLiveSourcesAndContinue = syncLiveSources.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logError(
          "provider registry instance sync failed; keeping subscription alive",
          {
            cause: Cause.pretty(cause),
          },
        );
      }),
      Scope.provide(serviceScope),
    );

    yield* upsertProviders(
      fallbackProviders.filter((_, index) => !awaitingBootInstances.has(bootInstances[index]!)),
      { publish: false },
    );
    const instanceChanges = yield* instanceRegistry.subscribeChanges;
    yield* syncLiveSources;
    yield* Stream.runForEach(
      Stream.fromSubscription(instanceChanges),
      () => syncLiveSourcesAndContinue,
    ).pipe(Effect.forkScoped);

    const recoverRefreshFailure = Effect.fn("recoverRefreshFailure")(function* (
      cause: Cause.Cause<unknown>,
    ) {
      if (Cause.hasInterruptsOnly(cause)) {
        return yield* Effect.interrupt;
      }
      yield* Effect.logError("provider registry refresh failed; preserving cached providers", {
        cause: Cause.pretty(cause),
      });
      return yield* Ref.get(providersRef);
    });

    const updateProviders = (
      update: (providers: ReadonlyArray<ServerProvider>) => ReadonlyArray<ServerProvider>,
    ) =>
      Ref.modify(providersRef, (currentProviders) => {
        const nextProviders = stampProviderRevisions(update(currentProviders));
        return [[currentProviders, nextProviders] as const, nextProviders];
      }).pipe(
        Effect.tap(([previousProviders, nextProviders]) =>
          haveProvidersChanged(previousProviders, nextProviders)
            ? PubSub.publish(changesPubSub, nextProviders)
            : Effect.void,
        ),
        Effect.map(([, nextProviders]) => nextProviders),
      );

    const refreshWorkspaceSnapshot = Effect.fn("refreshWorkspaceSnapshot")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string;
      readonly scanCwd?: string;
      readonly resolveScanCwd?: () => Effect.Effect<string | null>;
      readonly fresh?: boolean;
      // Set by an instance's own report that its workspace skills changed.
      readonly rescan?: ProviderInstance;
    }) {
      const workspaceSnapshotOf = (candidate: ServerProvider | undefined) =>
        candidate?.workspaceSnapshots?.find((s) => s.cwd === input.cwd);
      // What clients saw before the awaited scan, which may already have published the change.
      const heldBeforeWait = input.rescan
        ? workspaceSnapshotOf(
            (yield* Ref.get(providersRef)).find(
              (candidate) => candidate.instanceId === input.instanceId,
            ),
          )
        : undefined;
      // A rescan waits for a running scan, which may have read files before the hook linked them.
      // Claims are read before snapshots: a scan publishes before it releases its claim.
      const runningScan = input.rescan
        ? (yield* Ref.get(workspaceRefreshesRef)).get(input.rescan)?.get(input.cwd)?.token
        : undefined;
      if (runningScan) yield* Deferred.await(runningScan);
      if (input.fresh) {
        const freshNowMs = DateTime.toEpochMillis(yield* DateTime.now);
        // R39 + R47: Mark only currently active in-flight scans for other providers at `input.cwd`
        // as invalidated so they cannot be joined or restore stale data without retaining a
        // permanent per-cwd map entry after the scan finishes.
        yield* Ref.update(workspaceRefreshesRef, (refreshes) => {
          let changed = false;
          const next = new Map(refreshes);
          for (const [otherInstance, byCwd] of refreshes) {
            if (otherInstance.instanceId === input.instanceId) continue;
            const running = byCwd.get(input.cwd);
            if (running === undefined || running.invalidated === true) continue;
            changed = true;
            next.set(
              otherInstance,
              new Map(byCwd).set(input.cwd, { ...running, invalidated: true }),
            );
          }
          return changed ? next : refreshes;
        });
        yield* updateProviders((providers) =>
          providers.map((candidate) => {
            if (candidate.instanceId === input.instanceId) return candidate;
            return dropProviderWorkspaceSnapshot(candidate, input.cwd, freshNowMs, {
              advanceWhenAbsent: candidate.enabled,
            });
          }),
        );
      }
      const initialInstance = yield* instanceRegistry.getInstance(input.instanceId);
      const initialBasisGeneration = currentWorkspaceBasisGeneration(input.instanceId);
      const providers = yield* Ref.get(providersRef);
      const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
      const scannedFrom = workspaceSnapshotOf(provider);
      const now = yield* DateTime.now;
      const effectiveScanCwd = input.scanCwd ?? input.cwd;
      let currentProviders = providers;
      let currentProvider = provider;
      let instance = initialInstance;
      let currentScannedFrom =
        scannedFrom !== undefined &&
        instance !== undefined &&
        workspaceRowMeta.get(scannedFrom)?.owner === instance
          ? scannedFrom
          : undefined;
      const expectedScanCwd = input.scanCwd !== undefined ? effectiveScanCwd : undefined;
      const publishedScanCwd =
        currentScannedFrom === undefined
          ? undefined
          : workspaceRowMeta.get(currentScannedFrom)?.scanCwd;
      // R56: When a pinned refresh targets a `snapshotForCwd` provider, require the cached row's
      // scanCwd provenance to match `expectedScanCwd` (never accept provenance-less native rows
      // only to strip them in `filterForeignWorkspaceRow` without starting a scan).
      const scanCwdMatches =
        expectedScanCwd !== undefined && instance?.snapshotForCwd !== undefined
          ? publishedScanCwd === expectedScanCwd
          : publishedScanCwd === undefined || publishedScanCwd === effectiveScanCwd;
      // R39 + R40: Fence cache hits against BOTH authoritative instance ownership AND row ownership
      // so a newly installed replacement instance can never hit its predecessor's cached row.
      let snapshotStillCurrent =
        !input.fresh &&
        !input.rescan &&
        instance !== undefined &&
        isAuthoritativeInstanceSync(input.instanceId, instance) &&
        currentScannedFrom !== undefined &&
        !isProviderWorkspaceSnapshotPending(currentScannedFrom) &&
        isProviderWorkspaceSnapshotCurrent(currentScannedFrom, DateTime.toEpochMillis(now)) &&
        scanCwdMatches;
      if (snapshotStillCurrent && instance?.isWorkspaceSnapshotStale !== undefined) {
        const publishedProvenanceKey =
          currentScannedFrom === undefined
            ? undefined
            : workspaceRowMeta.get(currentScannedFrom)?.provenanceKey;
        const staleResult = yield* instance
          .isWorkspaceSnapshotStale(effectiveScanCwd, { publishedProvenanceKey })
          .pipe(
            // R66: Enclose driver-internal physical-path + direnv (5s) + parallel settings (2s)
            // validation budgets so healthy workspaces never time out on ordinary refreshes.
            Effect.timeoutOption("10 seconds"),
            Effect.map((maybe) => (Option.isSome(maybe) ? maybe.value : ("timedOut" as const))),
            Effect.orElseSucceed(() => "timedOut" as const),
          );
        if (staleResult === "timedOut") {
          // R64 + R65: A timed-out provenance check must NEVER validate a cached row as a cache hit,
          // must not re-enter `snapshotForCwd` against the same stalled mount, and must preserve
          // WeakMap provider metadata when stripping the unverified row.
          return stripProviderWorkspaceRow(currentProviders, input.instanceId, input.cwd);
        }
        const stale = staleResult;
        const currentScanCwd =
          input.resolveScanCwd === undefined
            ? effectiveScanCwd
            : yield* input.resolveScanCwd().pipe(Effect.orElseSucceed(() => null));
        if (currentScanCwd === null) {
          // R65: A timed-out scan target re-resolution must NEVER validate a cached row or
          // re-enter `snapshotForCwd` against the same stalled mount.
          return stripProviderWorkspaceRow(currentProviders, input.instanceId, input.cwd);
        }
        // R36 + R39 + R40 + R41 + R42 + R43: Revalidate authoritative instance, auth-basis
        // generation, scan directory, row ownership, provenance key, and cached row after async
        // staleness checks so concurrent reconciliation, worktree recreation, auth transitions,
        // or removal cannot return a stale row.
        instance = yield* instanceRegistry.getInstance(input.instanceId);
        currentProviders = yield* Ref.get(providersRef);
        currentProvider = currentProviders.find(
          (candidate) => candidate.instanceId === input.instanceId,
        );
        const refreshedRow = workspaceSnapshotOf(currentProvider);
        const refreshedScannedFrom =
          refreshedRow !== undefined &&
          instance !== undefined &&
          workspaceRowMeta.get(refreshedRow)?.owner === instance
            ? refreshedRow
            : undefined;
        snapshotStillCurrent =
          !stale &&
          currentScanCwd === effectiveScanCwd &&
          instance !== undefined &&
          instance === initialInstance &&
          isAuthoritativeInstanceSync(input.instanceId, instance) &&
          currentWorkspaceBasisGeneration(input.instanceId) === initialBasisGeneration &&
          (refreshedScannedFrom === undefined
            ? undefined
            : workspaceRowMeta.get(refreshedScannedFrom)?.provenanceKey) ===
            publishedProvenanceKey &&
          currentProvider !== undefined &&
          currentProvider.enabled &&
          Equal.equals(refreshedScannedFrom, currentScannedFrom);
        currentScannedFrom = refreshedScannedFrom;
      }
      if (!instance) {
        return filterForeignWorkspaceRow(currentProviders, input.instanceId, input.cwd, undefined);
      }
      if (!currentProvider || !currentProvider.enabled || snapshotStillCurrent) {
        return filterForeignWorkspaceRow(
          currentProviders,
          input.instanceId,
          input.cwd,
          instance,
          instance.snapshotForCwd !== undefined ? expectedScanCwd : undefined,
        );
      }
      // Use scan start for TTL, not checkedAt inherited from the machine health check.
      const scannedAt = DateTime.formatIso(now);
      const snapshotForCwd = instance.snapshotForCwd;
      if (!snapshotForCwd) {
        return filterForeignWorkspaceRow(currentProviders, input.instanceId, input.cwd, instance);
      }
      const activeInstance = instance;
      // A report never enrolls a cwd nobody requested, nor outlives the instance that made it.
      if (
        input.rescan &&
        (input.rescan !== activeInstance || (!runningScan && !currentScannedFrom))
      ) {
        return currentProviders;
      }
      const token = yield* Deferred.make<boolean>();
      let unverifiedOnFailure = false;
      let scanCompleted = false;
      const startedBasisGeneration = currentWorkspaceBasisGeneration(input.instanceId);
      const initialScanBasePublicationId =
        currentScannedFrom === undefined
          ? undefined
          : workspaceRowMeta.get(currentScannedFrom)?.publicationId;
      // A machine refresh can change this cwd's snapshot or auth basis, so capture both after it.
      const refreshMachineSnapshot = input.fresh
        ? (activeInstance.invalidateCaches ?? Effect.void).pipe(
            Effect.andThen(refreshInstance(input.instanceId)),
            Effect.andThen(
              Effect.gen(function* () {
                const postRefreshBasisGeneration = currentWorkspaceBasisGeneration(
                  input.instanceId,
                );
                if (postRefreshBasisGeneration !== startedBasisGeneration) {
                  yield* Ref.update(workspaceRefreshesRef, (refreshes) => {
                    const current = refreshes.get(activeInstance);
                    const running = current?.get(input.cwd);
                    if (running?.token !== token) return refreshes;
                    const next = new Map(refreshes);
                    next.set(
                      activeInstance,
                      new Map(current).set(input.cwd, {
                        ...running,
                        basisGeneration: postRefreshBasisGeneration,
                      }),
                    );
                    return next;
                  });
                }
                const current = yield* Ref.get(providersRef);
                const row = workspaceSnapshotOf(
                  current.find((candidate) => candidate.instanceId === input.instanceId),
                );
                const rowMeta = row === undefined ? undefined : workspaceRowMeta.get(row);
                const ownedRow =
                  rowMeta !== undefined && rowMeta.owner === activeInstance ? row : undefined;
                return {
                  scanBase: ownedRow,
                  scanBasePublicationId:
                    ownedRow === undefined ? undefined : rowMeta?.publicationId,
                  scanBasisGeneration: postRefreshBasisGeneration,
                };
              }),
            ),
          )
        : Effect.succeed({
            scanBase: currentScannedFrom,
            scanBasePublicationId: initialScanBasePublicationId,
            scanBasisGeneration: startedBasisGeneration,
          });
      const runScan = refreshMachineSnapshot.pipe(
        Effect.flatMap(({ scanBase, scanBasePublicationId, scanBasisGeneration }) =>
          snapshotForCwd(effectiveScanCwd).pipe(
            Effect.map((scopedSnapshot) => ({
              scanBase,
              scanBasePublicationId,
              scanBasisGeneration,
              scopedSnapshot,
            })),
            // R34 + R35 + R36 + R39 + R41 + R43: If a scan fails after the effective scanCwd or
            // workspace provenance changed, drop the stale cached snapshot and advance
            // `workspaceRescannedAt` — fenced against authoritative instance ownership,
            // publication identity, and auth-basis generation inside the mutation callback.
            Effect.tapError(() =>
              Effect.gen(function* () {
                const liveInstance = yield* instanceRegistry.getInstance(input.instanceId);
                if (liveInstance !== activeInstance) return;
                const previousMeta =
                  scanBase === undefined ? undefined : workspaceRowMeta.get(scanBase);
                const previousScanCwd = previousMeta?.scanCwd;
                const previousProvenanceKey = previousMeta?.provenanceKey;
                let scanCwdChanged =
                  previousScanCwd !== undefined && previousScanCwd !== effectiveScanCwd;
                const staleOutcome =
                  !scanCwdChanged && activeInstance.isWorkspaceSnapshotStale !== undefined
                    ? yield* activeInstance
                        .isWorkspaceSnapshotStale(effectiveScanCwd, {
                          publishedProvenanceKey: previousProvenanceKey,
                        })
                        .pipe(
                          Effect.timeoutOption("10 seconds"),
                          Effect.map((maybe) =>
                            Option.isSome(maybe) ? maybe.value : ("timedOut" as const),
                          ),
                          Effect.orElseSucceed(() => "timedOut" as const),
                        )
                    : false;
                const staleForEnv = staleOutcome === true;
                const staleTimedOut = staleOutcome === "timedOut";
                let resolveTimedOut = false;
                // R45 + R65: Re-resolve the scan directory AFTER awaiting `isWorkspaceSnapshotStale`
                // so worktree recreation drops the stale parent row and a timeout marks the cached
                // row unverified instead of serving it back on recovery.
                if (
                  !scanCwdChanged &&
                  !staleForEnv &&
                  !staleTimedOut &&
                  input.resolveScanCwd !== undefined
                ) {
                  const currentScanCwd = yield* input
                    .resolveScanCwd()
                    .pipe(Effect.orElseSucceed(() => null));
                  if (currentScanCwd === null) {
                    resolveTimedOut = true;
                  } else {
                    scanCwdChanged = currentScanCwd !== effectiveScanCwd;
                  }
                }
                scanCompleted = true;
                if (scanCwdChanged || staleForEnv || staleTimedOut || resolveTimedOut) {
                  unverifiedOnFailure = true;
                }
                // R67 + R68: A background rescan (whether owner or waiter that joined an RPC claim)
                // has no caller reply to strip; drop the stale row from `providersRef` on
                // verification timeouts as well as confirmed staleness.
                const activeClaimNow = Ref.getUnsafe(workspaceRefreshesRef)
                  .get(activeInstance)
                  ?.get(input.cwd);
                const dropFromCache =
                  scanCwdChanged ||
                  staleForEnv ||
                  ((input.rescan !== undefined || activeClaimNow?.rescanJoined === true) &&
                    (staleTimedOut || resolveTimedOut));
                if (!dropFromCache) return;
                const liveInstanceAfterCheck = yield* instanceRegistry.getInstance(
                  input.instanceId,
                );
                if (liveInstanceAfterCheck !== activeInstance) return;
                const failedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
                yield* updateProviders((latestProviders) => {
                  const activeScan = Ref.getUnsafe(workspaceRefreshesRef)
                    .get(activeInstance)
                    ?.get(input.cwd);
                  if (
                    !isAuthoritativeInstanceSync(input.instanceId, activeInstance) ||
                    activeScan?.token !== token ||
                    activeScan.invalidated === true ||
                    currentWorkspaceBasisGeneration(input.instanceId) !== scanBasisGeneration
                  ) {
                    return latestProviders;
                  }
                  let invalidated = false;
                  const nextProviders = latestProviders.map((candidate) => {
                    const currentRow = workspaceSnapshotOf(candidate);
                    const currentRowMeta =
                      currentRow === undefined ? undefined : workspaceRowMeta.get(currentRow);
                    const ownedCurrentRow =
                      currentRowMeta !== undefined && currentRowMeta.owner === activeInstance
                        ? currentRow
                        : undefined;
                    // R37 + R41 + R43: Distinguish LRU eviction (`ownedCurrentRow === undefined`)
                    // and machine-only `modelsPending` clones (same `publicationId`) from a genuine
                    // newer workspace publication by this instance.
                    if (
                      candidate.instanceId !== input.instanceId ||
                      (ownedCurrentRow !== undefined &&
                        currentRowMeta!.publicationId !== scanBasePublicationId)
                    ) {
                      return candidate;
                    }
                    const nextCandidate = dropProviderWorkspaceSnapshot(
                      candidate,
                      input.cwd,
                      failedAtMs,
                      { advanceWhenAbsent: true },
                    );
                    if (nextCandidate !== candidate) {
                      invalidated = true;
                    }
                    return nextCandidate;
                  });
                  return invalidated ? nextProviders : latestProviders;
                });
              }),
            ),
          ),
        ),
        // Scans fail on error; returned inventory remains valid even when provider health reports an error.
        Effect.flatMap(({ scanBase, scanBasePublicationId, scanBasisGeneration, scopedSnapshot }) =>
          Effect.gen(function* () {
            const liveInstance = yield* instanceRegistry.getInstance(input.instanceId);
            if (liveInstance !== activeInstance) {
              scanCompleted = true;
              return filterForeignWorkspaceRow(
                yield* Ref.get(providersRef),
                input.instanceId,
                input.cwd,
                liveInstance,
                expectedScanCwd,
              );
            }
            // R43 + R65: Revalidate requested-to-effective scan directory before publishing so a
            // worktree recreated (or timed out) while its probe ran never caches the stale row.
            const postScanCwd =
              scopedSnapshot.discardStale === true || input.resolveScanCwd === undefined
                ? effectiveScanCwd
                : yield* input.resolveScanCwd().pipe(Effect.orElseSucceed(() => null));
            const effectiveDiscardStale =
              scopedSnapshot.discardStale === true || postScanCwd !== effectiveScanCwd;
            if (effectiveDiscardStale) {
              scanCompleted = true;
              unverifiedOnFailure = true;
              const discardedNow = yield* DateTime.now;
              return yield* updateProviders((latestProviders) => {
                const activeScan = Ref.getUnsafe(workspaceRefreshesRef)
                  .get(activeInstance)
                  ?.get(input.cwd);
                if (
                  !isAuthoritativeInstanceSync(input.instanceId, activeInstance) ||
                  activeScan?.token !== token ||
                  activeScan.invalidated === true ||
                  currentWorkspaceBasisGeneration(input.instanceId) !== scanBasisGeneration
                ) {
                  return latestProviders;
                }
                const discardedAtMs = DateTime.toEpochMillis(discardedNow);
                let invalidated = false;
                const nextProviders = latestProviders.map((candidate) => {
                  const currentRow = workspaceSnapshotOf(candidate);
                  const currentRowMeta =
                    currentRow === undefined ? undefined : workspaceRowMeta.get(currentRow);
                  const ownedCurrentRow =
                    currentRowMeta !== undefined && currentRowMeta.owner === activeInstance
                      ? currentRow
                      : undefined;
                  // R37 + R41 + R43: Distinguish LRU eviction and machine-only `modelsPending`
                  // clones from a genuine newer workspace publication by this instance.
                  if (
                    candidate.instanceId !== input.instanceId ||
                    (ownedCurrentRow !== undefined &&
                      currentRowMeta!.publicationId !== scanBasePublicationId)
                  ) {
                    return candidate;
                  }
                  const nextCandidate = dropProviderWorkspaceSnapshot(
                    candidate,
                    input.cwd,
                    discardedAtMs,
                    { advanceWhenAbsent: true },
                  );
                  if (nextCandidate !== candidate) {
                    invalidated = true;
                  }
                  return nextCandidate;
                });
                return invalidated ? nextProviders : latestProviders;
              });
            }
            scanCompleted = true;
            return yield* updateProviders((latestProviders) => {
              // R38 + R39 + R41 + R47: Validate authoritative instance ownership, active un-invalidated
              // scan token, AND auth-basis generation inside the atomic mutation.
              const activeScan = Ref.getUnsafe(workspaceRefreshesRef)
                .get(activeInstance)
                ?.get(input.cwd);
              if (
                !isAuthoritativeInstanceSync(input.instanceId, activeInstance) ||
                activeScan?.token !== token ||
                activeScan.invalidated === true ||
                currentWorkspaceBasisGeneration(input.instanceId) !== scanBasisGeneration
              ) {
                return latestProviders;
              }
              return latestProviders.map((candidate) => {
                const currentRow = workspaceSnapshotOf(candidate);
                const currentRowMeta =
                  currentRow === undefined ? undefined : workspaceRowMeta.get(currentRow);
                const ownedCurrentRow =
                  currentRowMeta !== undefined && currentRowMeta.owner === activeInstance
                    ? currentRow
                    : undefined;
                // R38 + R39 + R40 + R43: Allow publication if `scanBase` was LRU-evicted, replaced
                // an unowned predecessor row, or was cloned machine-only with `modelsPending`
                // (preserving `publicationId`); suppress when a genuine newer workspace scan of
                // this instance already published a new `publicationId`.
                if (
                  candidate.instanceId !== input.instanceId ||
                  (ownedCurrentRow !== undefined &&
                    currentRowMeta!.publicationId !== scanBasePublicationId)
                ) {
                  return candidate;
                }
                const foreignPredecessorRow =
                  currentRow !== undefined && ownedCurrentRow === undefined;
                const previousMeta =
                  ownedCurrentRow === undefined ? undefined : workspaceRowMeta.get(ownedCurrentRow);
                const previousScanCwd = previousMeta?.scanCwd;
                const previousProvenance = previousMeta?.provenanceKey;
                // R46 + R47: For provenance-tracked drivers (`isWorkspaceSnapshotStale` defined) or
                // whenever either side carries a provenance key, missing provenance never matches;
                // only drivers that do not participate in provenance remain provenance-agnostic.
                const driverTracksProvenance =
                  activeInstance.isWorkspaceSnapshotStale !== undefined;
                const provenanceMatches =
                  ownedCurrentRow === undefined
                    ? true
                    : !driverTracksProvenance &&
                        previousProvenance === undefined &&
                        scopedSnapshot.workspaceProvenanceKey === undefined
                      ? true
                      : previousProvenance !== undefined &&
                        scopedSnapshot.workspaceProvenanceKey !== undefined &&
                        previousProvenance === scopedSnapshot.workspaceProvenanceKey;
                // R41: Never retain pending models, commands, or option descriptors from a
                // predecessor instance's unowned row.
                const retainPrevious =
                  !foreignPredecessorRow &&
                  (previousScanCwd === undefined || previousScanCwd === effectiveScanCwd) &&
                  provenanceMatches;
                const candidateForUpsert = foreignPredecessorRow
                  ? dropProviderWorkspaceSnapshot(candidate, input.cwd)
                  : candidate;
                const effectiveSlashCommandsPending =
                  scopedSnapshot.slashCommandsPending ?? scopedSnapshot.status === "error";
                const scanned = upsertProviderWorkspaceSnapshot(
                  candidateForUpsert,
                  input.cwd,
                  {
                    ...scopedSnapshot,
                    checkedAt: scannedAt,
                    // Without driver command discovery, retain previous commands after failed health checks and retry.
                    slashCommandsPending: effectiveSlashCommandsPending,
                  },
                  {
                    retainPrevious,
                    ...(retainPrevious && previousMeta?.verifiedModels !== undefined
                      ? { previousVerifiedModels: previousMeta.verifiedModels }
                      : {}),
                  },
                );
                scopedSnapshot.onPublish?.();
                // Clients keep fetched snapshots, so a changed rescan or proven provenance
                // change must advance `workspaceRescannedAt` so all on-demand clients refresh.
                const rescanned = workspaceSnapshotOf(scanned);
                if (rescanned !== undefined) {
                  const nextVerifiedModels = scopedSnapshot.workspaceModelsPending
                    ? (scopedSnapshot.workspaceModels ??
                      (retainPrevious
                        ? (ownedCurrentRow?.models ?? previousMeta?.verifiedModels)
                        : undefined))
                    : scopedSnapshot.workspaceModels;
                  const nextResolveScanCwd =
                    input.resolveScanCwd ??
                    (retainPrevious ? previousMeta?.resolveScanCwd : undefined);
                  workspaceRowMeta.set(rescanned, {
                    owner: activeInstance,
                    publicationId: ++nextWorkspaceRowPublicationId,
                    scanCwd: effectiveScanCwd,
                    ...(nextResolveScanCwd === undefined
                      ? {}
                      : { resolveScanCwd: nextResolveScanCwd }),
                    ...(scopedSnapshot.workspaceProvenanceKey === undefined
                      ? {}
                      : { provenanceKey: scopedSnapshot.workspaceProvenanceKey }),
                    ...(nextVerifiedModels === undefined
                      ? {}
                      : { verifiedModels: nextVerifiedModels }),
                  });
                }
                const held = heldBeforeWait ?? scanBase;
                const snapshotContentChanged = !(
                  Equal.equals(rescanned?.skills, held?.skills) &&
                  Equal.equals(rescanned?.models, held?.models) &&
                  Equal.equals(rescanned?.slashCommands, held?.slashCommands) &&
                  Equal.equals(rescanned?.optionDescriptors, held?.optionDescriptors)
                );
                // R44 + R53: Transitioning a complete row to pending/unverifiable advances
                // `workspaceRescannedAt` so on-demand clients drop stale rows, whereas LRU capacity
                // eviction at `MAX_WORKSPACE_SNAPSHOTS_PER_PROVIDER` does NOT bump provider-wide
                // `workspaceRescannedAt` (preventing a refetch storm when >16 cwds are open).
                const prevRowForTransition = ownedCurrentRow ?? scanBase;
                const transitionedToPending =
                  rescanned !== undefined &&
                  isProviderWorkspaceSnapshotPending(rescanned) &&
                  (prevRowForTransition === undefined ||
                    !isProviderWorkspaceSnapshotPending(prevRowForTransition));
                return !retainPrevious ||
                  transitionedToPending ||
                  (held !== undefined && snapshotContentChanged)
                  ? preserveProviderMeta(scanned, {
                      ...scanned,
                      workspaceRescannedAt: advanceWorkspaceRescannedAt(
                        scanned.workspaceRescannedAt,
                        DateTime.toEpochMillis(now),
                      ),
                    })
                  : scanned;
              });
            });
          }),
        ),
        Effect.ensuring(
          Ref.update(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(activeInstance);
            if (current?.get(input.cwd)?.token !== token) return refreshes;
            const next = new Map(refreshes);
            const nextCwds = new Map(current);
            nextCwds.delete(input.cwd);
            if (nextCwds.size) next.set(activeInstance, nextCwds);
            else next.delete(activeInstance);
            return next;
          }).pipe(
            Effect.andThen(
              Effect.suspend(() => Deferred.succeed(token, unverifiedOnFailure || !scanCompleted)),
            ),
          ),
        ),
      );
      // The claim and the fork happen together, so the token is always completed. The scan is
      // detached so a disconnecting owner cannot cancel the result its waiters depend on.
      const claim = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const inFlight = yield* Ref.modify(workspaceRefreshesRef, (refreshes) => {
            const current = refreshes.get(activeInstance);
            const running = current?.get(input.cwd);
            if (
              !input.fresh &&
              running !== undefined &&
              running.invalidated !== true &&
              running.effectiveScanCwd === effectiveScanCwd &&
              running.basisGeneration === startedBasisGeneration
            ) {
              if (input.rescan !== undefined && running.rescanJoined !== true) {
                const next = new Map(refreshes);
                next.set(
                  activeInstance,
                  new Map(current).set(input.cwd, { ...running, rescanJoined: true }),
                );
                return [running.token, next] as const;
              }
              return [running.token, refreshes] as const;
            }
            const next = new Map(refreshes);
            next.set(
              activeInstance,
              new Map(current).set(input.cwd, {
                token,
                effectiveScanCwd,
                basisGeneration: startedBasisGeneration,
                ...(input.rescan !== undefined ? { rescanJoined: true } : {}),
              }),
            );
            return [undefined, next] as const;
          });
          if (inFlight) return { inFlight } as const;
          return {
            // Starting now attaches the scan's `ensuring` before anything can close the scope.
            scan: yield* Effect.forkIn(runScan, serviceScope, { startImmediately: true }),
          } as const;
        }),
      );
      // Wait for the running scan: on-demand clients get its result only in this reply.
      if ("inFlight" in claim) {
        return yield* Deferred.await(claim.inFlight).pipe(
          Effect.flatMap((unverified) =>
            Effect.gen(function* () {
              // R68: If a background rescan joined an RPC claim that finished unverified (e.g.
              // raced past the owner's `tapError` check before `rescanJoined` was visible), drop
              // any still-stale row and advance `workspaceRescannedAt` under the same fences.
              if (input.rescan !== undefined && unverified) {
                const liveInstanceNow = yield* instanceRegistry.getInstance(input.instanceId);
                if (liveInstanceNow === activeInstance) {
                  const failedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
                  yield* updateProviders((latestProviders) => {
                    if (
                      !isAuthoritativeInstanceSync(input.instanceId, activeInstance) ||
                      currentWorkspaceBasisGeneration(input.instanceId) !== startedBasisGeneration
                    ) {
                      return latestProviders;
                    }
                    let invalidated = false;
                    const nextProviders = latestProviders.map((candidate) => {
                      const currentRow = workspaceSnapshotOf(candidate);
                      const currentRowMeta =
                        currentRow === undefined ? undefined : workspaceRowMeta.get(currentRow);
                      const ownedCurrentRow =
                        currentRowMeta !== undefined && currentRowMeta.owner === activeInstance
                          ? currentRow
                          : undefined;
                      if (
                        candidate.instanceId !== input.instanceId ||
                        (ownedCurrentRow !== undefined &&
                          currentRowMeta!.publicationId !== initialScanBasePublicationId)
                      ) {
                        return candidate;
                      }
                      const nextCandidate = dropProviderWorkspaceSnapshot(
                        candidate,
                        input.cwd,
                        failedAtMs,
                        { advanceWhenAbsent: candidate.enabled },
                      );
                      if (nextCandidate !== candidate) invalidated = true;
                      return nextCandidate;
                    });
                    return invalidated ? nextProviders : latestProviders;
                  });
                }
              }
              const [list, liveInstance] = yield* Effect.all([
                Ref.get(providersRef),
                instanceRegistry.getInstance(input.instanceId),
              ]);
              const filtered = filterForeignWorkspaceRow(
                list,
                input.instanceId,
                input.cwd,
                liveInstance,
                expectedScanCwd,
              );
              return unverified
                ? stripProviderWorkspaceRow(filtered, input.instanceId, input.cwd)
                : filtered;
            }),
          ),
        );
      }
      // R50 + R55 + R59 + R65: Read live `providersRef` after the scan finishes (matching waiters)
      // and filter against BOTH live instance ownership AND pinned `scanCwd`, stripping the
      // unverified row when the scan failed or timed out without proving freshness.
      return yield* Fiber.join(claim.scan).pipe(
        Effect.catchCause((cause) => recoverRefreshFailure(cause).pipe(Effect.as(undefined))),
        Effect.andThen(
          Effect.all([Ref.get(providersRef), instanceRegistry.getInstance(input.instanceId)]),
        ),
        Effect.map(([liveList, liveInstance]) => {
          const filtered = filterForeignWorkspaceRow(
            liveList,
            input.instanceId,
            input.cwd,
            liveInstance,
            expectedScanCwd,
          );
          return unverifiedOnFailure || !scanCompleted
            ? stripProviderWorkspaceRow(filtered, input.instanceId, input.cwd)
            : filtered;
        }),
      );
    });
    yield* Stream.runForEach(Stream.fromQueue(workspaceRescans), ({ instance, cwd }) =>
      Effect.gen(function* () {
        const providers = yield* Ref.get(providersRef);
        const provider = providers.find(
          (candidate) => candidate.instanceId === instance.instanceId,
        );
        const row = provider?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        const meta = row === undefined ? undefined : workspaceRowMeta.get(row);
        const resolveScanCwd = meta?.owner === instance ? meta.resolveScanCwd : undefined;
        const scanCwd =
          resolveScanCwd !== undefined
            ? yield* resolveScanCwd().pipe(Effect.orElseSucceed(() => null))
            : meta?.owner === instance && meta.scanCwd !== undefined
              ? meta.scanCwd
              : cwd;
        if (scanCwd === null) {
          // R66: Unlike RPC refreshes, a background rescan has no caller reply to strip; when the
          // stored target resolver times out, invalidate the cached row and advance
          // `workspaceRescannedAt` fenced against instance replacement and newer row publications.
          const liveInstance = yield* instanceRegistry.getInstance(instance.instanceId);
          if (liveInstance !== instance) return;
          const expectedPublicationId = meta?.owner === instance ? meta.publicationId : undefined;
          const timedOutAtMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* updateProviders((latestProviders) => {
            if (!isAuthoritativeInstanceSync(instance.instanceId, instance)) {
              return latestProviders;
            }
            let invalidated = false;
            const nextProviders = latestProviders.map((candidate) => {
              if (candidate.instanceId !== instance.instanceId) return candidate;
              const currentRow = candidate.workspaceSnapshots?.find(
                (snapshot) => snapshot.cwd === cwd,
              );
              const currentMeta =
                currentRow === undefined ? undefined : workspaceRowMeta.get(currentRow);
              if (
                currentRow !== undefined &&
                currentMeta?.owner === instance &&
                currentMeta.publicationId !== expectedPublicationId
              ) {
                return candidate;
              }
              const nextCandidate = dropProviderWorkspaceSnapshot(candidate, cwd, timedOutAtMs, {
                advanceWhenAbsent: true,
              });
              if (nextCandidate !== candidate) {
                invalidated = true;
              }
              return nextCandidate;
            });
            return invalidated ? nextProviders : latestProviders;
          });
          return;
        }
        yield* refreshWorkspaceSnapshot({
          instanceId: instance.instanceId,
          cwd,
          scanCwd,
          ...(resolveScanCwd === undefined ? {} : { resolveScanCwd }),
          rescan: instance,
        });
      }).pipe(Effect.ignoreCause({ log: true })),
    ).pipe(Effect.forkScoped);

    const runtimeModeLimits = Effect.fn("ProviderRegistry.runtimeModeLimits")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly scanCwd: string;
    }) {
      const instance = yield* instanceRegistry.getInstance(input.instanceId);
      return instance?.runtimeModeLimitsForCwd === undefined
        ? []
        : yield* instance.runtimeModeLimitsForCwd(input.scanCwd);
    });

    const invalidateModelCaches = Effect.fn("ProviderRegistry.invalidateModelCaches")(function* (
      input: Parameters<ProviderRegistry["Service"]["invalidateModelCaches"]>[0],
    ) {
      yield* manifestService.forceRefresh;
      const instances = yield* instanceRegistry.listInstances;
      yield* Effect.forEach(
        instances.filter(
          (instance) => input.instanceId === undefined || input.instanceId === instance.instanceId,
        ),
        (instance) =>
          Effect.gen(function* () {
            yield* instance.invalidateCaches ?? Effect.void;
            // Instance and full refreshes resolve installer metadata fresh
            // themselves; a cached workspace refresh needs it resolved here.
            const maintenance = yield* instance.snapshot.resolveMaintenance({
              fresh:
                input.instanceId !== undefined && input.cwd !== undefined && input.fresh !== true,
            });
            yield* Effect.forEach(
              latestProviderVersionCacheKeys(maintenance),
              latestVersions.invalidate,
              { discard: true },
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
      yield* Ref.update(cacheGenerationRef, (generation) => generation + 1);
    });

    const refreshModelCatalog = Effect.fn("ProviderRegistry.refreshModelCatalog")(function* () {
      const { updatedAt } = yield* manifestService.refreshOnDemand;
      // The first pass can be one that started before the fetch, so allow one more.
      for (let pass = 0; pass < 2; pass++) {
        if ((yield* Ref.get(probedManifestUpdatedAt)) === updatedAt) return;
        // A new model usually ships with the CLI release that supports it.
        yield* latestVersions.invalidateAll;
        yield* Ref.update(cacheGenerationRef, (generation) => generation + 1);
        yield* refreshAll();
      }
    });

    const refreshOneUsage = Effect.fn("refreshOneUsage")(function* (instance: ProviderInstance) {
      if (!instance.enabled || !instance.snapshot.refreshUsage) return;
      const providerSource = buildSnapshotSource(instance);
      const result = yield* instance.snapshot.refreshUsage.pipe(
        Effect.andThen(providerSource.getSnapshot),
        Effect.exit,
      );
      if (!(yield* isCurrentInstance(instance))) return;
      if (Exit.isFailure(result)) {
        if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt;
        yield* Effect.logWarning("provider usage limits refresh failed", result.cause).pipe(
          Effect.annotateLogs({
            instanceId: instance.instanceId,
            failure: Cause.hasDies(result.cause) ? "defect" : "error",
          }),
        );
        return;
      }
      yield* correlateSnapshotWithSource(providerSource, result.value).pipe(
        Effect.tap((correlated) => Effect.sync(() => tagWorkspaceRowsOwner(correlated, instance))),
        Effect.flatMap((correlated) => syncProvider(correlated, { owner: instance })),
      );
    });

    const refreshUsageLimitsInFlightRef = yield* Ref.make<Option.Option<Deferred.Deferred<void>>>(
      Option.none(),
    );

    const runAllUsageLimits = syncLiveSourcesAndContinue.pipe(
      Effect.andThen(Ref.get(liveSubsRef)),
      Effect.flatMap((instances) =>
        Effect.forEach(instances.values(), (instance) => refreshOneUsage(instance), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );

    // Claim and fork together: an interrupt between them would leave a completion nobody settles.
    const claimUsageLimitsRefresh = Effect.uninterruptibleMask((restore) =>
      Ref.modify(
        refreshUsageLimitsInFlightRef,
        (
          inFlight,
        ): readonly [
          { readonly owner: boolean; readonly completion: Deferred.Deferred<void> },
          Option.Option<Deferred.Deferred<void>>,
        ] => {
          if (Option.isSome(inFlight)) {
            return [{ owner: false, completion: inFlight.value }, inFlight];
          }
          const completion = Deferred.makeUnsafe<void>();
          return [{ owner: true, completion }, Option.some(completion)];
        },
      ).pipe(
        Effect.tap((claimed) =>
          claimed.owner
            ? restore(runAllUsageLimits).pipe(
                Effect.onExit((exit) =>
                  Ref.set(refreshUsageLimitsInFlightRef, Option.none()).pipe(
                    Effect.andThen(Deferred.done(claimed.completion, exit)),
                  ),
                ),
                Effect.forkDetach,
              )
            : Effect.void,
        ),
      ),
    );

    const refreshAllUsageLimits = Effect.fn("refreshAllUsageLimits")(function* () {
      const claimed = yield* claimUsageLimitsRefresh;
      yield* Deferred.await(claimed.completion);
    });

    const refreshUsageLimits = Effect.fn("ProviderRegistry.refreshUsageLimits")(function* (
      instanceId?: ProviderInstanceId,
    ) {
      if (instanceId === undefined) {
        yield* refreshAllUsageLimits();
        return;
      }
      yield* syncLiveSourcesAndContinue;
      const instance = (yield* Ref.get(liveSubsRef)).get(instanceId);
      if (!instance) return;
      yield* refreshOneUsage(instance);
    });

    return {
      getProviders: Ref.get(providersRef),
      refresh: (provider?: ProviderDriverKind) =>
        refresh(provider).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshInstance: (instanceId: ProviderInstanceId) =>
        refreshInstance(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      reloadSecretsAndRefresh: (instanceId?: ProviderInstanceId) =>
        reloadSecretsAndRefresh(instanceId).pipe(Effect.catchCause(recoverRefreshFailure)),
      rebuildMissingAndRefresh: rebuildMissingAndRefresh().pipe(
        Effect.catchCause(recoverRefreshFailure),
      ),
      applySecretAndRefresh: (reference: SecretReference, value: string) =>
        applySecretAndRefresh(reference, value).pipe(Effect.catchCause(recoverRefreshFailure)),
      refreshWorkspaceSnapshot: (input) =>
        refreshWorkspaceSnapshot(input).pipe(
          // R65: Preserve the filtered/timeout-stripped return list from `refreshWorkspaceSnapshot`
          // on success; only reload and strip on an unexpected failure caught here.
          Effect.catchCause((cause) =>
            recoverRefreshFailure(cause).pipe(
              Effect.flatMap((liveList) =>
                instanceRegistry
                  .getInstance(input.instanceId)
                  .pipe(
                    Effect.map((liveInstance) =>
                      stripProviderWorkspaceRow(
                        filterForeignWorkspaceRow(
                          liveList,
                          input.instanceId,
                          input.cwd,
                          liveInstance,
                          liveInstance?.snapshotForCwd !== undefined ? input.scanCwd : undefined,
                        ),
                        input.instanceId,
                        input.cwd,
                      ),
                    ),
                  ),
              ),
            ),
          ),
        ),
      refreshAfterUpdate,
      runtimeModeLimits,
      invalidateModelCaches,
      refreshModelCatalog: refreshModelCatalog().pipe(
        Effect.catchCause(recoverRefreshFailure),
        Effect.asVoid,
      ),
      refreshUsageLimits: (instanceId?: ProviderInstanceId) =>
        refreshUsageLimits(instanceId).pipe(
          Effect.catchCause(recoverRefreshFailure),
          Effect.asVoid,
        ),
      getProviderMaintenanceCapabilitiesForInstance,
      setProviderMaintenanceActionState,
      get streamChanges() {
        return Stream.fromPubSub(changesPubSub);
      },
      get subscribeChanges() {
        return PubSub.subscribe(changesPubSub).pipe(
          Effect.map((subscription) => {
            // R56: Never emit an older buffered provider list after a newer revision is already
            // committed in `providersRef` (e.g., while `upsertProviders` is persisting the new
            // list), preventing WebSocket config streams from regressing after `initialConfig`.
            let lastSeq = 0;
            return Stream.fromSubscription(subscription).pipe(
              Stream.mapEffect((emitted) =>
                Ref.get(providersRef).pipe(
                  Effect.map((live) => {
                    const emittedSeq = providersListSeq.get(emitted) ?? 0;
                    const liveSeq = providersListSeq.get(live) ?? 0;
                    const chosen = liveSeq > emittedSeq ? live : emitted;
                    const chosenSeq = Math.max(liveSeq, emittedSeq);
                    if (chosenSeq < lastSeq) return undefined;
                    lastSeq = chosenSeq;
                    return chosen;
                  }),
                ),
              ),
              Stream.filter((list): list is ReadonlyArray<ServerProvider> => list !== undefined),
            );
          }),
        );
      },
    } satisfies ProviderRegistry["Service"];
  }),
);
