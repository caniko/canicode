import {
  errorI18nMessage,
  type MarkedText,
  markedTextEnglish,
  resolveMarkedText,
  thrownErrorMessage,
  withI18nMessage,
} from "../errors/translatable.ts";
import {
  DEFAULT_CLIENT_SETTINGS,
  isSyncedClientSettingKey,
  type ClientSettings,
  type ClientSettingsPatch,
  type ClientSettingsSyncSnapshot,
  type SyncedClientSettingsPatch,
  type DesktopUpdateChannel,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerFeatureFlags,
  type ServerLifecycleWelcomePayload,
  type ServerLifecycleStreamReadyEvent,
  type ServerProviderWorkspaceSnapshot,
  ServerSelfUpdateError,
  applyWorkflowRunsUpdate,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateResult,
  resolveProviderInstanceEnabled,
  shouldRecommendDatabaseCompaction,
  USAGE_CONTRACT_VERSION,
  UsageSummary,
  type WorkflowRunsSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  EMPTY_ENVIRONMENT_COMPOSER_DRAFTS_STATE,
  applyComposerDraftsStreamEvent,
} from "./composerDraftSync.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
} from "./runtime.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";
import { workflowRunRefreshKey } from "../workflows.ts";
import {
  currentSession,
  isRpcClientError,
  request,
  requestGuarded,
  requestInSession,
  runStream,
  runStreamInSession,
  subscribe,
  subscribeDynamicWithSession,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import {
  applyServerConfigProjection,
  expandServerConfigStreamEvent,
  reuseUnchanged,
  type ServerConfigProjection,
  withoutEnvironmentThemes,
} from "./serverConfigProjection.ts";
import { mFallback, msg, select, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { bumpMcpGatewayRevision, mcpGatewayRevision } from "./mcpGatewayRevision.ts";

export type { ServerConfigProjection } from "./serverConfigProjection.ts";

export type ServerUpdateStage = "downloading" | "installing" | "resuming";

export type ServerUpdateState =
  | { readonly status: "idle" }
  | {
      readonly status: "running";
      readonly stage: ServerUpdateStage;
      readonly fromVersion: string;
      readonly targetVersion: string;
      /** The service launcher's id for an accepted update, used to find its outcome later. */
      readonly updateId?: string;
    }
  | {
      readonly status: "failed";
      readonly stage: ServerUpdateStage;
      readonly fromVersion: string;
      readonly targetVersion: string;
      readonly message: string;
      /** `message` as marked text, so it follows the UI language; absent for plain error text. */
      readonly i18nMessage?: MarkedText;
    };

export interface ServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly input: EnvironmentRpcInput<typeof WS_METHODS.serverUpdateServer>;
}

const IDLE_SERVER_UPDATE_STATE: ServerUpdateState = { status: "idle" };
const EMPTY_SERVER_UPDATE_STATE_ATOM = Atom.make<ServerUpdateState>(IDLE_SERVER_UPDATE_STATE).pipe(
  Atom.withLabel("environment-data:server:update-state:empty"),
);
export const serverUpdateStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ServerUpdateState>(IDLE_SERVER_UPDATE_STATE).pipe(
    Atom.withLabel(`environment-data:server:update-state:${environmentId}`),
  ),
);

export class ServerUpdateResumeTimeoutError extends Schema.TaggedError<ServerUpdateResumeTimeoutError>()(
  "ServerUpdateResumeTimeoutError",
  {
    environmentId: Schema.String,
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Could not confirm that the server resumed on t3@${{ version: this.targetVersion }}. Reconnect to check the update outcome.`,
    ];
  }
}

export class ServerUpdateProgressIncompleteError extends Schema.TaggedError<ServerUpdateProgressIncompleteError>()(
  "ServerUpdateProgressIncompleteError",
  {
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`The t3@${{ version: this.targetVersion }} update ended before the server accepted the restart.`,
    ];
  }
}

const DESKTOP_RESUMED_WITHOUT_UPDATE = msg(
  "The desktop app resumed without installing the prepared update.",
);

export class ServerUpdateTerminalError extends Schema.TaggedError<ServerUpdateTerminalError>()(
  "ServerUpdateTerminalError",
  {
    targetVersion: Schema.String,
    status: Schema.Literals(["committed", "rolled-back", "failed"]),
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.reason ?? markedTextEnglish(this.statusText);
  }

  get i18nMessage(): MarkedText | undefined {
    return this.reason === undefined
      ? this.statusText
      : this.reason === DESKTOP_RESUMED_WITHOUT_UPDATE
        ? [DESKTOP_RESUMED_WITHOUT_UPDATE]
        : undefined;
  }

  private get statusText(): MarkedText {
    const version = this.targetVersion;
    switch (this.status) {
      case "committed":
        return [msg`The t3@${{ version }} update committed.`];
      case "rolled-back":
        return [msg`The t3@${{ version }} update rolled-back.`];
      case "failed":
        return [msg`The t3@${{ version }} update failed.`];
    }
  }
}

// Covers the service launcher's 30-minute trial deadline (PREPARED_TIMEOUT_MS)
// and a final restart of the previous version when the trial rolls back.
const SERVER_UPDATE_RESUME_TIMEOUT = Duration.minutes(32);
// A live host replays its ready on subscribe within a round trip; past this, update without a baseline.
const SERVER_UPDATE_ACCEPTING_READY_TIMEOUT = Duration.seconds(5);

export function matchesServerUpdateReadyEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
): boolean {
  return result.updateId === undefined
    ? event.payload.environment.serverVersion === result.targetVersion
    : event.payload.updateOutcome?.id === result.updateId;
}

/**
 * `acceptedAt` is the `ready.at` of the process that accepted the update. A launcher host
 * that comes back as any other process ends the wait, so validation can reject a missing
 * or foreign outcome instead of timing out.
 */
function matchesServerUpdateResumeEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
  acceptedAt?: string,
): boolean {
  return (
    (result.method === "desktop-app" && result.desktopUpdateToken !== undefined) ||
    matchesServerUpdateReadyEvent(result, event) ||
    (result.updateId !== undefined && acceptedAt !== undefined && event.payload.at !== acceptedAt)
  );
}

export function validateServerUpdateReadyEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
): Effect.Effect<void, ServerUpdateTerminalError> {
  if (result.updateId === undefined) return Effect.void;
  const reported = event.payload.updateOutcome;
  const outcome = reported?.id === result.updateId ? reported : undefined;
  if (
    outcome?.status === "committed" &&
    outcome.targetVersion === result.targetVersion &&
    event.payload.environment.serverVersion === result.targetVersion
  ) {
    return Effect.void;
  }
  return Effect.fail(
    new ServerUpdateTerminalError({
      targetVersion: result.targetVersion,
      status: outcome?.status ?? "failed",
      reason:
        outcome?.reason ??
        "The service launcher resumed without committing the requested server version.",
    }),
  );
}

/**
 * The sleep before each nudge is the pacer: a connection that fails instantly
 * re-enters backoff immediately and would otherwise spin a tight retry loop.
 *
 * Callers fork this as a child of the update command so it is interrupted as
 * soon as the update settles, whether it succeeds, fails, or times out.
 */
export function nudgeReconnectDuringUpdateRestart(input: {
  readonly stateChanges: Stream.Stream<
    {
      readonly phase: string;
      readonly lastFailure?: { readonly reason: string } | null;
    },
    unknown
  >;
  readonly retryNow: Effect.Effect<void>;
  readonly interval?: Duration.Duration;
}): Effect.Effect<void> {
  return input.stateChanges.pipe(
    Stream.filter(
      (state) =>
        state.phase === "backoff" ||
        (state.phase === "blocked" && state.lastFailure?.reason === "authentication"),
    ),
    Stream.runForEach(() =>
      Effect.sleep(input.interval ?? Duration.seconds(1)).pipe(Effect.andThen(input.retryNow)),
    ),
    Effect.timeoutOption(SERVER_UPDATE_RESUME_TIMEOUT),
    Effect.ignore,
  );
}

function waitForNextEnvironmentReconnect<E>(
  stateChanges: Stream.Stream<{ readonly phase: string }, E>,
): Effect.Effect<void, E> {
  return stateChanges.pipe(
    Stream.dropWhile((state) => state.phase === "connected"),
    Stream.filter((state) => state.phase === "connected"),
    Stream.runHead,
    Effect.asVoid,
  );
}

const runDesktopCommitWithReconnectObserver = Effect.fn("runDesktopCommitWithReconnectObserver")(
  function* <EState, ECommit>(
    stateChanges: Stream.Stream<{ readonly phase: string }, EState>,
    commit: Effect.Effect<void, ECommit>,
  ) {
    const armed = yield* Deferred.make<void>();
    const reconnected = yield* Deferred.make<void>();
    const observer = yield* stateChanges.pipe(
      Stream.tap(() => Deferred.succeed(armed, undefined)),
      waitForNextEnvironmentReconnect,
      Effect.andThen(Deferred.succeed(reconnected, undefined)),
      Effect.forkChild,
    );
    yield* Deferred.await(armed);
    const commitExit = yield* commit.pipe(Effect.exit);
    if (Exit.isSuccess(commitExit)) {
      yield* Fiber.interrupt(observer);
      return;
    }
    if (!isLegacyUpdateHandoffLoss(commitExit.cause)) {
      yield* Fiber.interrupt(observer);
      return yield* Effect.failCause(commitExit.cause);
    }
    yield* Deferred.await(reconnected).pipe(Effect.timeout(SERVER_UPDATE_RESUME_TIMEOUT));
    return yield* Effect.failCause(commitExit.cause);
  },
);

export const waitForDesktopUpdateTarget = Effect.fn("waitForDesktopUpdateTarget")(function* <
  EReady,
  ECommit,
>(
  targetVersion: string,
  nextReady: Effect.Effect<ServerLifecycleStreamReadyEvent, EReady>,
  retryCommit: Effect.Effect<void, ECommit>,
): Effect.fn.Return<ServerLifecycleStreamReadyEvent, EReady | ECommit | ServerUpdateTerminalError> {
  const maxCommitAttempts = 3;
  for (let attempt = 1; attempt <= maxCommitAttempts; attempt += 1) {
    const ready = yield* nextReady;
    if (ready.payload.environment.serverVersion === targetVersion) return ready;
    if (attempt === maxCommitAttempts) break;
    const retryExit = yield* retryCommit.pipe(Effect.exit);
    if (Exit.isSuccess(retryExit)) break;
    if (!isLegacyUpdateHandoffLoss(retryExit.cause)) {
      return yield* Effect.failCause(retryExit.cause);
    }
  }
  return yield* new ServerUpdateTerminalError({
    targetVersion,
    status: "failed",
    reason: DESKTOP_RESUMED_WITHOUT_UPDATE,
  });
});

function serverUpdateStateForProgressEvent(
  fromVersion: string,
  targetVersion: string,
  event: ServerSelfUpdateProgressEvent,
): Extract<ServerUpdateState, { status: "running" }> {
  return {
    status: "running",
    stage:
      event.type !== "complete"
        ? event.stage
        : event.result.method === "desktop-app" && event.result.desktopUpdateToken !== undefined
          ? "installing"
          : "resuming",
    fromVersion,
    targetVersion,
    ...(event.type === "complete" && event.result.updateId !== undefined
      ? { updateId: event.result.updateId }
      : {}),
  };
}

function serverUpdateStateForServerVersion(
  state: ServerUpdateState,
  serverVersion: string | null,
): ServerUpdateState {
  return state.status === "idle" ||
    state.status === "running" ||
    serverVersion === null ||
    state.fromVersion === serverVersion
    ? state
    : IDLE_SERVER_UPDATE_STATE;
}

function serverUpdateFailureMessage(error: unknown, resolve: M = mFallback): string {
  return error instanceof Error
    ? (thrownErrorMessage(error, resolve) ?? error.message)
    : resolve(msg("Server update failed."));
}

/** The failed state's `message` and, when the text is ours, its marked text. */
export function serverUpdateFailure(error: unknown): {
  readonly message: string;
  readonly i18nMessage?: MarkedText;
} {
  const i18nMessage =
    error instanceof Error ? errorI18nMessage(error) : [msg("Server update failed.")];
  return i18nMessage === undefined
    ? { message: serverUpdateFailureMessage(error) }
    : { message: serverUpdateFailureMessage(error), i18nMessage };
}

/** Marked text for a desktop app whose build track differs from its saved update track. */
export function desktopTrackMismatchText(mismatch: {
  readonly buildChannel: DesktopUpdateChannel;
  readonly savedChannel: DesktopUpdateChannel;
}): string | Msg {
  return msg`This ${select(
    { build: mismatch.buildChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )} build can't update from the ${select(
    { saved: mismatch.savedChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )} track on its own. Switch the update track back to ${select(
    { build: mismatch.buildChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )}, or use Review beside Update track to retry the switch to ${select(
    { saved: mismatch.savedChannel },
    {
      nightly: "Nightly",
      other: "Stable",
    },
  )}.`;
}

const isServerSelfUpdateError = Schema.is(ServerSelfUpdateError);

/** Gives a host's track mismatch marked text; older hosts send only the English `reason`. */
export function localizeServerSelfUpdateError<E>(error: E): E {
  if (!isServerSelfUpdateError(error) || error.trackMismatch === undefined) return error;
  return withI18nMessage(
    error,
    msg("Server update failed:"),
    desktopTrackMismatchText(error.trackMismatch),
  );
}

export function serverUpdateFailureText(
  state: Extract<ServerUpdateState, { status: "failed" }>,
  resolve: M = mFallback,
): string {
  return state.i18nMessage === undefined
    ? state.message
    : resolveMarkedText(state.i18nMessage, resolve);
}

function isRpcSocketError(error: unknown): boolean {
  if (!isRpcClientError(error)) {
    return false;
  }
  switch (error.reason._tag) {
    case "SocketReadError":
    case "SocketWriteError":
    case "SocketCloseError":
      return true;
    default:
      return false;
  }
}

export function isLegacyUpdateHandoffLoss(cause: Cause.Cause<unknown>): boolean {
  if (Cause.hasInterruptsOnly(cause)) {
    return true;
  }
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => Cause.isFailReason(reason) && isRpcSocketError(reason.error))
  );
}

export function resolveServerUpdateProgressResult<E>(
  targetVersion: string,
  terminal: Option.Option<ServerSelfUpdateResult>,
  streamExit: Exit.Exit<void, E>,
  accepted?: ServerSelfUpdateResult,
): Effect.Effect<ServerSelfUpdateResult, E | ServerUpdateProgressIncompleteError> {
  if (
    Option.isSome(terminal) &&
    (Exit.isSuccess(streamExit) || isLegacyUpdateHandoffLoss(streamExit.cause))
  ) {
    return Effect.succeed(terminal.value);
  }
  if (Exit.isFailure(streamExit)) {
    if (accepted !== undefined && isLegacyUpdateHandoffLoss(streamExit.cause)) {
      return Effect.succeed(accepted);
    }
    return Effect.failCause(streamExit.cause);
  }
  return Effect.fail(new ServerUpdateProgressIncompleteError({ targetVersion }));
}

const cachedConfigSnapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

export interface ServerConfigSubscriptionOptions {
  readonly omitKeybindings?: boolean;
  readonly environmentThemes?: boolean;
  readonly usageLimitSources?: boolean;
  readonly hostPressure?: boolean;
  readonly usageLimitsCommand?: boolean;
  readonly providerCatalogsOnDemand?: boolean;
  readonly providerCatalogDigests?: boolean;
  readonly providerStatusDeltas?: boolean;
  readonly modelCapabilityProfiles?: boolean;
}

type ServerProviderEntry = ServerConfig["providers"][number];

/** Machine slash commands and skills a cwd snapshot reply carried, with the digest they belong to. */
export interface FetchedMachineCatalog {
  readonly instanceId: ProviderInstanceId;
  readonly digest: string;
  readonly slashCommands: ServerProviderEntry["slashCommands"];
  readonly skills: ServerProviderEntry["skills"];
}

function withFetchedMachineCatalogs(
  projection: ServerConfigProjection,
  catalogs: ReadonlyArray<FetchedMachineCatalog>,
): ServerConfigProjection {
  let changed = false;
  const providers = projection.config.providers.map((provider) => {
    const catalog = catalogs.find((entry) => entry.instanceId === provider.instanceId);
    // Only the lists of the live catalog apply. A reply for an older one is dropped, and a
    // reply that lands before the config names its digest applies when the config does.
    if (
      catalog === undefined ||
      catalog.digest !== provider.catalogDigest ||
      provider.loadedCatalogDigest === catalog.digest
    ) {
      return provider;
    }
    changed = true;
    return {
      ...provider,
      slashCommands: catalog.slashCommands,
      skills: catalog.skills,
      loadedCatalogDigest: catalog.digest,
    };
  });
  return changed ? { ...projection, config: { ...projection.config, providers } } : projection;
}

// Configs are JSON-shaped. Missing and undefined object fields persist identically.
// `ignoreCheckStamps` treats `checkedAt` fields as equal.
function sameCacheValue(previous: unknown, next: unknown, ignoreCheckStamps = false): boolean {
  if (previous === next) return true;
  if (
    previous === null ||
    next === null ||
    typeof previous !== "object" ||
    typeof next !== "object"
  ) {
    return false;
  }
  if (Array.isArray(previous) || Array.isArray(next)) {
    if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) {
      return false;
    }
    for (let index = 0; index < previous.length; index += 1) {
      if (!sameCacheValue(previous[index], next[index], ignoreCheckStamps)) return false;
    }
    return true;
  }
  if (
    Object.getPrototypeOf(previous) !== Object.prototype ||
    Object.getPrototypeOf(next) !== Object.prototype
  ) {
    return false;
  }
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  return (
    Object.keys(before).every(
      (key) =>
        (ignoreCheckStamps && key === "checkedAt") ||
        sameCacheValue(
          before[key],
          Object.hasOwn(after, key) ? after[key] : undefined,
          ignoreCheckStamps,
        ),
    ) && Object.keys(after).every((key) => Object.hasOwn(before, key) || after[key] === undefined)
  );
}
export function pickSyncedClientPatch(patch: ClientSettingsPatch): SyncedClientSettingsPatch {
  const synced = Object.entries(patch).filter(
    ([key, value]) => value !== undefined && isSyncedClientSettingKey(key),
  );
  return Object.fromEntries(synced) as SyncedClientSettingsPatch;
}

export function diffSyncedClientSettings(
  current: ClientSettings,
  next: ClientSettings,
): SyncedClientSettingsPatch {
  return Object.fromEntries(
    Object.entries(next).filter(
      ([key, value]) =>
        value !== undefined &&
        isSyncedClientSettingKey(key) &&
        !sameCacheValue(current[key as keyof ClientSettings], value),
    ),
  ) as SyncedClientSettingsPatch;
}

export type ClientSettingsSyncStep =
  | { readonly kind: "none" }
  | { readonly kind: "seed"; readonly patch: SyncedClientSettingsPatch }
  | { readonly kind: "apply"; readonly settings: ClientSettings };

export function reconcileClientSettings(input: {
  readonly local: ClientSettings;
  readonly server: ClientSettingsSyncSnapshot;
  readonly pending: SyncedClientSettingsPatch;
}): ClientSettingsSyncStep {
  if (!input.server.seeded) {
    const patch = diffSyncedClientSettings(DEFAULT_CLIENT_SETTINGS, input.local);
    return Object.keys(patch).length === 0 ? { kind: "none" } : { kind: "seed", patch };
  }
  const settings = {
    ...input.local,
    ...pickSyncedClientPatch(input.server.settings),
    ...pickSyncedClientPatch(input.pending),
  };
  return sameCacheValue(input.local, settings) ? { kind: "none" } : { kind: "apply", settings };
}

/** Keeps the latest local value visible until all queued writes to that key have answered. */
export class PendingClientSettingsWrites {
  private readonly entries = new Map<string, { value: unknown; inFlight: number }>();

  begin(patch: SyncedClientSettingsPatch): void {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || !isSyncedClientSettingKey(key)) continue;
      this.entries.set(key, { value, inFlight: (this.entries.get(key)?.inFlight ?? 0) + 1 });
    }
  }

  settle(patch: SyncedClientSettingsPatch): void {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      const entry = this.entries.get(key);
      if (entry === undefined) continue;
      if (entry.inFlight === 1) this.entries.delete(key);
      else entry.inFlight -= 1;
    }
  }

  snapshot(): SyncedClientSettingsPatch {
    return Object.fromEntries(
      Array.from(this.entries, ([key, { value }]) => [key, value]),
    ) as SyncedClientSettingsPatch;
  }

  clear(): void {
    this.entries.clear();
  }
}

const CHECK_STAMP_SAVE_INTERVAL_MS = 5 * 60_000;

export const makeEnvironmentServerConfigState = Effect.fn("EnvironmentServerConfigState.make")(
  function* (
    subscription: ServerConfigSubscriptionOptions,
    // Merged into the state, so the cache keeps the lists for the next launch and for offline.
    machineCatalogs: Stream.Stream<ReadonlyArray<FetchedMachineCatalog>> = Stream.empty,
    onLiveConfig?: (config: ServerConfig, session: RpcSession | undefined) => void,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const cache = yield* Persistence.EnvironmentCacheStore;
    const environmentId = supervisor.target.environmentId;
    const cachedConfig = yield* cache.loadServerConfig(environmentId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not load cached server configuration.").pipe(
          Effect.annotateLogs({
            environmentId,
            ...safeErrorLogAttributes(error),
          }),
          Effect.as(Option.none<ServerConfig>()),
        ),
      ),
    );
    // R51: Strip per-boot workspace revision/epoch fields from cached client configs so a server
    // restart resetting revisions to 1 never collides with persisted bootstrap state.
    const stripLiveWorkspaceRevisions = (config: ServerConfig): ServerConfig => {
      const needsStrip = config.providers.some(
        (provider) =>
          provider.workspaceBasisEpoch !== undefined ||
          provider.workspaceBasisRevision !== undefined ||
          provider.workspaceBasisCoverageRevision !== undefined,
      );
      if (!needsStrip) return config;
      return {
        ...config,
        providers: config.providers.map((provider) => {
          if (
            provider.workspaceBasisEpoch === undefined &&
            provider.workspaceBasisRevision === undefined &&
            provider.workspaceBasisCoverageRevision === undefined
          ) {
            return provider;
          }
          const {
            workspaceBasisEpoch: _epoch,
            workspaceBasisRevision: _rev,
            workspaceBasisCoverageRevision: _covRev,
            ...rest
          } = provider;
          return rest;
        }),
      };
    };
    const state = yield* SubscriptionRef.make<Option.Option<ServerConfigProjection>>(
      Option.map(cachedConfig, (cached) => {
        const sanitized = stripLiveWorkspaceRevisions(withoutEnvironmentThemes(cached));
        return {
          config: sanitized,
          latestEvent: cachedConfigSnapshotEvent(sanitized),
          source: "cache" as const,
        };
      }),
    );
    const persistence = yield* Queue.sliding<ServerConfig>(1);
    const pendingPersistence = yield* Ref.make<Option.Option<ServerConfig>>(Option.none());
    let lastPersisted = Option.getOrUndefined(
      Option.map(cachedConfig, stripLiveWorkspaceRevisions),
    );
    let lastPersistedAt = 0;

    const persist = Effect.fn("EnvironmentServerConfigState.persist")(function* (
      config: ServerConfig,
    ) {
      // A cached stall would read as a fresh freeze on the next launch, and
      // serverTime changes every connect, which would rewrite the cache each time.
      // Pressure is live-only; workspace basis epoch/revision are per-boot live counters.
      const {
        environmentThemes: _themes,
        usageLimitSources: _sources,
        lastEventLoopStall: _stall,
        hostPressure: _pressure,
        serverTime: _serverTime,
        ...rawCacheable
      } = config;
      const cacheable = stripLiveWorkspaceRevisions(rawCacheable);
      if (lastPersisted !== undefined && sameCacheValue(lastPersisted, cacheable)) {
        return true;
      }
      // Hosts re-stamp every provider's `checkedAt` each status check, every few seconds across
      // several hosts, and each save re-encodes the whole config with its model lists.
      const now = yield* Clock.currentTimeMillis;
      if (
        lastPersisted !== undefined &&
        now - lastPersistedAt < CHECK_STAMP_SAVE_INTERVAL_MS &&
        sameCacheValue(lastPersisted, cacheable, true)
      ) {
        return true;
      }
      const saved = yield* cache.saveServerConfig(environmentId, cacheable).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist cached server configuration.").pipe(
            Effect.annotateLogs({
              environmentId,
              ...safeErrorLogAttributes(error),
            }),
            Effect.as(false),
          ),
        ),
      );
      if (saved) {
        lastPersisted = cacheable;
        lastPersistedAt = now;
      }
      return saved;
    });

    const persistPending = Effect.fn("EnvironmentServerConfigState.persistPending")(function* (
      config: ServerConfig,
    ) {
      if (!(yield* persist(config))) {
        return;
      }
      yield* Ref.update(pendingPersistence, (pending) =>
        Option.isSome(pending) && pending.value === config ? Option.none() : pending,
      );
    });

    yield* Effect.addFinalizer(() =>
      Ref.get(pendingPersistence).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (config) => persist(config).pipe(Effect.asVoid),
          }),
        ),
      ),
    );

    yield* runCachePersistence(persistence, persistPending).pipe(Effect.forkScoped);

    type Update = {
      readonly isServerConfig: boolean;
      readonly session?: RpcSession;
      readonly apply: (
        current: Option.Option<ServerConfigProjection>,
      ) => Option.Option<ServerConfigProjection>;
    };
    // Written and read inside the one update loop below.
    let fetchedCatalogs: ReadonlyArray<FetchedMachineCatalog> = [];
    const subscribeInput = {
      ...(subscription.omitKeybindings === true ? { omitKeybindings: true } : {}),
      ...(subscription.environmentThemes === true ? { environmentThemes: true } : {}),
      ...(subscription.usageLimitSources === true ? { usageLimitSources: true } : {}),
      ...(subscription.hostPressure === true ? { hostPressure: true } : {}),
      ...(subscription.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
      ...(subscription.providerCatalogsOnDemand === true ? { providerCatalogsOnDemand: true } : {}),
      ...(subscription.providerCatalogDigests === true ? { providerCatalogDigests: true } : {}),
      ...(subscription.providerStatusDeltas === true ? { providerStatusDeltas: true } : {}),
      ...(subscription.modelCapabilityProfiles === true ? { modelCapabilityProfiles: true } : {}),
    };
    // R53: Bind every server config push to the exact RpcSession that delivered it, and keep local
    // machine-catalog merges separate so they never fire `onLiveConfig` or prune pending replies.
    const configUpdates = subscribeDynamicWithSession(WS_METHODS.subscribeServerConfig, () =>
      Effect.succeed(subscribeInput),
    ).pipe(
      Stream.map(([session, event]): Update => ({
        isServerConfig: true,
        session,
        apply: (current) => {
          const next = applyServerConfigProjection(current, expandServerConfigStreamEvent(event));
          return fetchedCatalogs.length === 0
            ? next
            : Option.map(next, (projection) =>
                withFetchedMachineCatalogs(projection, fetchedCatalogs),
              );
        },
      })),
    );
    const catalogUpdates = machineCatalogs.pipe(
      Stream.map((catalogs): Update => ({
        isServerConfig: false,
        apply: (current) => {
          fetchedCatalogs = catalogs;
          return Option.map(current, (projection) =>
            withFetchedMachineCatalogs(projection, catalogs),
          );
        },
      })),
    );

    // One loop for both sources, so a fetched catalog never overwrites a newer config event.
    yield* Stream.merge(configUpdates, catalogUpdates).pipe(
      Stream.runForEach((update) =>
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          const next = update.apply(current);
          if (Option.isNone(next) || next.value === Option.getOrUndefined(current)) {
            return;
          }
          if (update.isServerConfig && next.value.source === "live") {
            onLiveConfig?.(next.value.config, update.session);
          }
          yield* Ref.set(pendingPersistence, Option.some(next.value.config));
          yield* SubscriptionRef.set(state, next);
          yield* Queue.offer(persistence, next.value.config);
        }),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

function serverConfigStateChanges(
  environmentId: EnvironmentId,
  subscription: ServerConfigSubscriptionOptions,
  machineCatalogs: Stream.Stream<ReadonlyArray<FetchedMachineCatalog>>,
  onLiveConfig?: (config: ServerConfig, session: RpcSession | undefined) => void,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentServerConfigState(subscription, machineCatalogs, onLiveConfig).pipe(
        Effect.map((state) =>
          SubscriptionRef.changes(state).pipe(
            Stream.filterMap((projection) =>
              Option.match(projection, {
                onNone: () => Result.failVoid,
                onSome: (value) => Result.succeed(value),
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

function applyServerWelcomeEvent(
  current: EnvironmentServerWelcomeState,
  session: RpcSession,
  event: {
    readonly type: "welcome" | "ready" | "legacyThreadMigration";
    readonly payload: unknown;
  },
): EnvironmentServerWelcomeState {
  return event.type === "welcome" && current.currentSession === session
    ? {
        ...current,
        welcomeSession: session,
        welcome: event.payload as ServerLifecycleWelcomePayload,
      }
    : current;
}

export interface EnvironmentServerWelcomeState {
  readonly currentSession: RpcSession | null;
  readonly welcomeSession: RpcSession | null;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

export function resolveServerWelcomeState(
  state: EnvironmentServerWelcomeState,
): ServerLifecycleWelcomePayload | null {
  return state.currentSession === state.welcomeSession ? state.welcome : null;
}

export const makeEnvironmentServerWelcomeState = Effect.fn("EnvironmentServerWelcomeState.make")(
  function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const initialSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
    const state = yield* SubscriptionRef.make<EnvironmentServerWelcomeState>({
      currentSession: initialSession,
      welcomeSession: null,
      welcome: null,
    });

    const updateWithCurrentSession = Effect.fn(
      "EnvironmentServerWelcomeState.updateWithCurrentSession",
    )(function* (
      update: (
        current: EnvironmentServerWelcomeState,
        currentSession: RpcSession | null,
      ) => EnvironmentServerWelcomeState,
    ) {
      return yield* SubscriptionRef.modifyEffect(state, (current) =>
        SubscriptionRef.get(supervisor.session).pipe(
          Effect.map(
            (latestSession) =>
              [undefined, update(current, Option.getOrNull(latestSession))] as const,
          ),
        ),
      );
    });

    yield* SubscriptionRef.changes(supervisor.session).pipe(
      Stream.runForEach(() =>
        updateWithCurrentSession((current, currentSession) => ({
          ...current,
          currentSession,
        })),
      ),
      Effect.forkScoped,
    );

    yield* subscribeDynamicWithSession(
      WS_METHODS.subscribeServerLifecycle,
      Effect.fn("EnvironmentServerWelcomeState.makeSubscribeInput")(function* (session) {
        yield* updateWithCurrentSession((current, currentSession) =>
          currentSession === session
            ? {
                ...current,
                currentSession,
                welcomeSession: session,
                welcome: null,
              }
            : { ...current, currentSession },
        );
        return {};
      }),
    ).pipe(
      Stream.runForEach(([session, event]) =>
        updateWithCurrentSession((current, currentSession) =>
          applyServerWelcomeEvent(
            {
              ...current,
              currentSession,
            },
            session,
            event,
          ),
        ),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

function serverWelcomeStateChanges(environmentId: EnvironmentId) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentServerWelcomeState().pipe(
        Effect.map((state) =>
          SubscriptionRef.changes(state).pipe(Stream.map(resolveServerWelcomeState)),
        ),
      ),
    ),
  );
}

/** Whether an environment's server turned on a feature flag; unset flags and unloaded configs are off. */
export function hasFeatureFlag(
  config: Pick<ServerConfig, "featureFlags"> | null | undefined,
  flag: keyof ServerFeatureFlags,
): boolean {
  return config?.featureFlags?.[flag] === true;
}

export function resolveServerConfigValue(
  projection: ServerConfigProjection | null,
  initialConfig: ServerConfig | null,
): ServerConfig | null {
  if (
    projection?.source === "live" &&
    (initialConfig === null ||
      projection.config.environment.serverVersion === initialConfig.environment.serverVersion)
  ) {
    return projection.config;
  }
  return initialConfig ?? projection?.config ?? null;
}

/**
 * The provider-wide fields a workspace snapshot builds on. A live session, a sign-out, a
 * /usage-limits change, or a server rescan that changed the skills shows up here, so a snapshot
 * fetched before it no longer applies.
 */
const providerAuthBasis = (provider: ServerProviderEntry | undefined) =>
  provider?.auth === undefined
    ? undefined
    : {
        authStatus: provider.auth.status,
        ...(provider.auth.type === undefined ? {} : { authType: provider.auth.type }),
        ...(provider.auth.endpoint === undefined ? {} : { authEndpoint: provider.auth.endpoint }),
        ...(provider.auth.email === undefined
          ? {}
          : { authEmail: provider.auth.email.toLowerCase() }),
        ...(provider.auth.profileId === undefined
          ? {}
          : { authProfileId: provider.auth.profileId }),
        ...(provider.auth.workspaceId === undefined
          ? {}
          : { authWorkspaceId: provider.auth.workspaceId }),
      };

const snapshotBasis = (provider: ServerProviderEntry | undefined) => {
  if (provider === undefined) return undefined;
  // R49 + R50 + R51: Prefer the server-issued `workspaceBasisDigest` (computed before wire
  // stripping) together with per-boot `workspaceBasisEpoch` and monotonic `workspaceBasisRevision`
  // when present so config pushes and sparse workspace refresh replies share one exact, epoch-fenced,
  // strictly ordered basis identity.
  if (provider.workspaceBasisDigest !== undefined) {
    return {
      workspaceBasisDigest: provider.workspaceBasisDigest,
      ...(provider.workspaceBasisEpoch === undefined
        ? {}
        : { workspaceBasisEpoch: provider.workspaceBasisEpoch }),
      ...(provider.workspaceBasisRevision === undefined
        ? {}
        : { workspaceBasisRevision: provider.workspaceBasisRevision }),
      ...(provider.workspaceBasisCoverageRevision === undefined
        ? {}
        : { workspaceBasisCoverageRevision: provider.workspaceBasisCoverageRevision }),
    };
  }
  return {
    enabled: provider.enabled,
    models: provider.models,
    // Backend/account identity changes invalidate fetched per-cwd snapshots even when the machine
    // catalog is unchanged (while excluding usage-updated `label` so same-account limit ticks keep them).
    ...(provider.auth === undefined ? {} : providerAuthBasis(provider)),
    // The digest stands for the lists, which load with a snapshot and must not unseat it.
    ...(provider.catalogDigest === undefined
      ? { slashCommands: provider.slashCommands, skills: provider.skills }
      : { catalogDigest: provider.catalogDigest }),
    ...(provider.workspaceRescannedAt === undefined
      ? {}
      : { workspaceRescannedAt: provider.workspaceRescannedAt }),
    ...(provider.workspaceBasisEpoch === undefined
      ? {}
      : { workspaceBasisEpoch: provider.workspaceBasisEpoch }),
    ...(provider.workspaceBasisRevision === undefined
      ? {}
      : { workspaceBasisRevision: provider.workspaceBasisRevision }),
    ...(provider.workspaceBasisCoverageRevision === undefined
      ? {}
      : { workspaceBasisCoverageRevision: provider.workspaceBasisCoverageRevision }),
  };
};

interface FetchedWorkspaceSnapshot {
  readonly instanceId: ProviderInstanceId;
  readonly snapshot: ServerProviderWorkspaceSnapshot;
  readonly basis: ReturnType<typeof snapshotBasis>;
  /** Basis held before a self-triggered refresh pushed its updated `workspaceRescannedAt`. */
  readonly prePushBasis?: ReturnType<typeof snapshotBasis>;
  /** Per-boot server epoch that produced this snapshot, if known. */
  readonly epoch?: string;
  /** Monotonic server workspace-basis revision that produced this snapshot, if known. */
  readonly revision?: number;
  /** Independent `/usage-limits` coverage revision component (R63). */
  readonly coverageRevision?: number;
  /** Target server revision awaited on the config stream before this reply-first entry promotes. */
  readonly pendingRevision?: number;
  /** Target `/usage-limits` coverage revision awaited before this reply-first entry promotes. */
  readonly pendingCoverageRevision?: number;
  /** Minimum live revision observed when `pendingRevision` was armed (guards server restarts). */
  readonly pendingFloorRevision?: number;
  /** Minimum live coverage revision observed when `pendingRevision` was armed. */
  readonly pendingFloorCoverageRevision?: number;
  /** New RPC session whose initial live config snapshot is awaited before promoting this reply. */
  readonly pendingSession?: RpcSession;
  /** Prior live RPC session whose buffered pushes must not prune this new-session pending reply. */
  readonly pendingPriorSession?: RpcSession;
}

const MAX_FETCHED_WORKSPACE_SNAPSHOTS = 32;

const isPendingRevisionAheadOf = (
  entry: FetchedWorkspaceSnapshot,
  currentProvider: ServerProviderEntry | undefined,
): boolean => {
  if (
    entry.pendingRevision === undefined ||
    currentProvider?.workspaceBasisRevision === undefined ||
    entry.epoch !== currentProvider.workspaceBasisEpoch
  ) {
    return false;
  }
  const curP = currentProvider.workspaceBasisRevision;
  const curC = currentProvider.workspaceBasisCoverageRevision ?? 0;
  const targetP = entry.pendingRevision;
  const targetC = entry.pendingCoverageRevision ?? 0;
  const floorP = entry.pendingFloorRevision ?? 0;
  const floorC = entry.pendingFloorCoverageRevision ?? 0;
  return (
    curP >= floorP &&
    curC >= floorC &&
    curP <= targetP &&
    curC <= targetC &&
    (curP < targetP || curC < targetC)
  );
};

// Retire invalidated bases without discarding reply-first entries across same-epoch pushes.
export function pruneInvalidatedWorkspaceSnapshots(
  fetched: ReadonlyArray<FetchedWorkspaceSnapshot>,
  config: ServerConfig,
  liveSession?: RpcSession,
): ReadonlyArray<FetchedWorkspaceSnapshot> {
  if (
    fetched.length === 0 ||
    config.environment.capabilities.providerWorkspaceSnapshotsOnDemand !== true
  ) {
    return fetched;
  }
  const providerByInstance = new Map(
    config.providers.map((provider) => [provider.instanceId, provider] as const),
  );
  let changed = false;
  const kept: Array<FetchedWorkspaceSnapshot> = [];
  for (const entry of fetched) {
    // R54: A buffered config push from the prior session must not prune a pending reply that
    // already arrived on a newer RPC session before that newer session's initial snapshot.
    if (
      entry.pendingSession !== undefined &&
      liveSession !== undefined &&
      liveSession !== entry.pendingSession &&
      liveSession === entry.pendingPriorSession
    ) {
      kept.push(entry);
      continue;
    }
    const currentProvider = providerByInstance.get(entry.instanceId);
    const currentBasis = currentProvider === undefined ? undefined : snapshotBasis(currentProvider);
    if (currentProvider === undefined || currentBasis === undefined) {
      changed = true;
      continue;
    }
    const currentRev = currentProvider.workspaceBasisRevision;
    if (entry.pendingRevision !== undefined && currentRev !== undefined) {
      if (isPendingRevisionAheadOf(entry, currentProvider)) {
        kept.push(entry);
        continue;
      }
      if (
        entry.epoch === currentProvider.workspaceBasisEpoch &&
        currentRev === entry.pendingRevision &&
        (currentProvider.workspaceBasisCoverageRevision ?? 0) ===
          (entry.pendingCoverageRevision ?? 0) &&
        Equal.equals(entry.basis, currentBasis)
      ) {
        changed = true;
        kept.push({
          instanceId: entry.instanceId,
          snapshot: entry.snapshot,
          basis: entry.basis,
          ...(entry.epoch === undefined ? {} : { epoch: entry.epoch }),
          ...(entry.revision === undefined ? {} : { revision: entry.revision }),
          ...(entry.coverageRevision === undefined
            ? {}
            : { coverageRevision: entry.coverageRevision }),
        });
        continue;
      }
      changed = true;
      continue;
    }
    if (Equal.equals(entry.basis, currentBasis)) {
      if (entry.prePushBasis !== undefined || entry.pendingRevision !== undefined) {
        // The matching config push has now arrived; retire prePushBasis so an old basis cannot match again.
        changed = true;
        kept.push({
          instanceId: entry.instanceId,
          snapshot: entry.snapshot,
          basis: entry.basis,
          ...(entry.epoch === undefined ? {} : { epoch: entry.epoch }),
          ...(entry.revision === undefined ? {} : { revision: entry.revision }),
        });
      } else {
        kept.push(entry);
      }
      continue;
    }
    if (entry.prePushBasis !== undefined && Equal.equals(entry.prePushBasis, currentBasis)) {
      kept.push(entry);
      continue;
    }
    changed = true;
  }
  return changed ? kept : fetched;
}

// Attach fetched rows only to their matching machine catalog. Older servers send all rows.
export function withFetchedWorkspaceSnapshots(
  config: ServerConfig,
  fetched: ReadonlyArray<FetchedWorkspaceSnapshot>,
): ServerConfig {
  if (
    fetched.length === 0 ||
    config.environment.capabilities.providerWorkspaceSnapshotsOnDemand !== true
  ) {
    return config;
  }
  return {
    ...config,
    providers: config.providers.map((provider) => {
      // A dropped snapshot reads as lost, and the composer fetches it again.
      const currentBasis = snapshotBasis(provider);
      const own = fetched.filter(
        (entry) =>
          entry.instanceId === provider.instanceId && Equal.equals(entry.basis, currentBasis),
      );
      return own.length === 0
        ? provider
        : { ...provider, workspaceSnapshots: own.map((entry) => entry.snapshot) };
    }),
  };
}

export function recordFetchedWorkspaceSnapshot(
  current: ReadonlyArray<FetchedWorkspaceSnapshot>,
  input: { readonly instanceId: ProviderInstanceId; readonly cwd: string; readonly fresh: boolean },
  providers: ServerConfig["providers"],
  configProvider: ServerProviderEntry | undefined,
  prePushConfigProvider?: ServerProviderEntry | undefined,
  options?: {
    readonly pendingRevision?: number | undefined;
    readonly pendingCoverageRevision?: number | undefined;
    readonly pendingFloorRevision?: number | undefined;
    readonly pendingFloorCoverageRevision?: number | undefined;
    readonly pendingSession?: RpcSession | undefined;
    readonly pendingPriorSession?: RpcSession | undefined;
  },
): ReadonlyArray<FetchedWorkspaceSnapshot> {
  const basis = snapshotBasis(configProvider);
  const epoch = configProvider?.workspaceBasisEpoch;
  const revision = configProvider?.workspaceBasisRevision;
  const coverageRevision = configProvider?.workspaceBasisCoverageRevision;
  const pendingRevision = options?.pendingRevision;
  const pendingCoverageRevision = options?.pendingCoverageRevision;
  const pendingFloorRevision = options?.pendingFloorRevision;
  const pendingFloorCoverageRevision = options?.pendingFloorCoverageRevision;
  const pendingSession = options?.pendingSession;
  const pendingPriorSession = options?.pendingPriorSession;
  const prePushBasisCandidate =
    prePushConfigProvider === undefined ? undefined : snapshotBasis(prePushConfigProvider);
  const prePushBasis =
    prePushBasisCandidate !== undefined && !Equal.equals(prePushBasisCandidate, basis)
      ? prePushBasisCandidate
      : undefined;
  const snapshot = providers
    .find((provider) => provider.instanceId === input.instanceId)
    ?.workspaceSnapshots?.find((candidate) => candidate.cwd === input.cwd);
  const matchingEntries = current.filter(
    (entry) => entry.instanceId === input.instanceId && entry.snapshot.cwd === input.cwd,
  );
  // R50 + R51 + R63 + R64: Within the same server epoch, never let a strictly older 2D basis
  // vector `(revision, coverageRevision)` overwrite a newer already-recorded entry, and retain
  // crossing pending vectors (e.g. `(11, 4)` vs `(10, 5)`) alongside each other until live config
  // resolves which transition arrives first.
  const incomingC = coverageRevision ?? 0;
  if (
    revision !== undefined &&
    matchingEntries.some((entry) => {
      if (entry.epoch !== epoch || entry.revision === undefined) return false;
      const entryC = entry.coverageRevision ?? 0;
      return (
        revision <= entry.revision &&
        incomingC <= entryC &&
        (revision < entry.revision || incomingC < entryC) &&
        (pendingFloorRevision === undefined || revision >= pendingFloorRevision)
      );
    })
  ) {
    return current;
  }
  const exactStored = matchingEntries.find(
    (entry) =>
      entry.epoch === epoch &&
      entry.revision === revision &&
      entry.coverageRevision === coverageRevision,
  );
  // A cached answer from the server would otherwise re-render every config reader.
  if (
    !input.fresh &&
    snapshot &&
    exactStored &&
    Equal.equals(exactStored.snapshot, snapshot) &&
    Equal.equals(exactStored.basis, basis) &&
    Equal.equals(exactStored.prePushBasis, prePushBasis) &&
    exactStored.pendingRevision === pendingRevision &&
    exactStored.pendingCoverageRevision === pendingCoverageRevision &&
    exactStored.pendingFloorRevision === pendingFloorRevision &&
    exactStored.pendingFloorCoverageRevision === pendingFloorCoverageRevision &&
    exactStored.pendingSession === pendingSession &&
    exactStored.pendingPriorSession === pendingPriorSession
  ) {
    return current;
  }
  // R48 + R64 + R65: Cross-provider invalidation for `fresh: true` is driven by the server's
  // pre-scan config-generation push (`ProviderRegistry`), not reply arrival. Preserve crossing
  // pending entries for the same `(instanceId, cwd)` even when the crossing response carries no
  // snapshot so a crossing empty response cannot delete a pending snapshot before its push.
  const isCrossingPending = (existing: FetchedWorkspaceSnapshot): boolean =>
    existing.pendingRevision !== undefined &&
    existing.epoch === epoch &&
    existing.revision !== undefined &&
    revision !== undefined &&
    ((existing.revision > revision && (existing.coverageRevision ?? 0) < incomingC) ||
      (existing.revision < revision && (existing.coverageRevision ?? 0) > incomingC));
  const kept = current.filter(
    (entry) =>
      entry.snapshot.cwd !== input.cwd ||
      entry.instanceId !== input.instanceId ||
      isCrossingPending(entry),
  );
  if (!snapshot) return kept.length === current.length ? current : kept;
  const entry: FetchedWorkspaceSnapshot = {
    instanceId: input.instanceId,
    snapshot,
    basis,
    ...(prePushBasis === undefined ? {} : { prePushBasis }),
    ...(epoch === undefined ? {} : { epoch }),
    ...(revision === undefined ? {} : { revision }),
    ...(coverageRevision === undefined ? {} : { coverageRevision }),
    ...(pendingRevision === undefined ? {} : { pendingRevision }),
    ...(pendingCoverageRevision === undefined ? {} : { pendingCoverageRevision }),
    ...(pendingFloorRevision === undefined ? {} : { pendingFloorRevision }),
    ...(pendingFloorCoverageRevision === undefined ? {} : { pendingFloorCoverageRevision }),
    ...(pendingSession === undefined ? {} : { pendingSession }),
    ...(pendingPriorSession === undefined ? {} : { pendingPriorSession }),
  };
  return [...kept, entry].slice(-MAX_FETCHED_WORKSPACE_SNAPSHOTS);
}

const USAGE_STALE_TIME_MS = 2 * 60_000;
const USAGE_IDLE_TTL_MS = 30 * 60_000;
const USAGE_MAX_STALE_MS = 60_000;

const baseUsageSummaryPersistence = persistQuery(UsageSummary);
const isHourlyUsagePersistenceKey = (key: string) => key.includes('"resolution":"hour"');
const usageSummaryPersistence: QueryPersistence<UsageSummary> = {
  load: (environmentId, key) =>
    isHourlyUsagePersistenceKey(key)
      ? Effect.succeedNone
      : baseUsageSummaryPersistence
          .load(environmentId, key)
          .pipe(
            Effect.map(
              Option.filter((summary) => summary.contractVersion === USAGE_CONTRACT_VERSION),
            ),
          ),
  save: (environmentId, key, value) =>
    isHourlyUsagePersistenceKey(key) || value.sources.some((source) => source.refreshing === true)
      ? Effect.void
      : baseUsageSummaryPersistence.save(environmentId, key, value),
};

export function createServerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
    E
  >,
  options: {
    readonly initialConfigValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
    readonly omitKeybindings?: boolean;
    readonly environmentThemes?: boolean;
    readonly usageLimitSources?: boolean;
    readonly hostPressure?: boolean;
    readonly usageLimitsCommand?: boolean;
    readonly providerCatalogsOnDemand?: boolean;
    readonly providerCatalogDigests?: boolean;
    readonly providerStatusDeltas?: boolean;
    readonly modelCapabilityProfiles?: boolean;
    /** Machine refresh replies carry no providers; the config stream already delivers them. */
    readonly omitRefreshedProviders?: boolean;
  },
) {
  const configScheduler = createAtomCommandScheduler();
  const updateScheduler = createAtomCommandScheduler();
  const forcedFreshUsageEnvironments = new Set<EnvironmentId>();
  const configConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const fetchedMachineCatalogsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<FetchedMachineCatalog>>([]).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:server:fetched-machine-catalogs:${environmentId}`),
    ),
  );
  const fetchedWorkspaceSnapshotsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<FetchedWorkspaceSnapshot>>([]).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:server:fetched-workspace-snapshots:${environmentId}`),
    ),
  );
  // R36 + R37 + R38 + R53: Track monotonic per-(environment, instance) basis generations AND the
  // exact RpcSession that delivered each live config push so new-session replies arriving before
  // their initial snapshot are cleanly distinguished from stale old-session replies with zero race.
  const workspaceBasisGenerations = new Map<
    EnvironmentId,
    Map<
      ProviderInstanceId,
      {
        basis: ReturnType<typeof snapshotBasis>;
        provider: ServerProviderEntry | undefined;
        generation: number;
        session: RpcSession | undefined;
      }
    >
  >();
  const environmentLiveConfigCount = new Map<EnvironmentId, number>();
  const seenLiveConfigSessions = new Map<EnvironmentId, WeakSet<RpcSession>>();
  const latestLiveConfigSession = new Map<EnvironmentId, RpcSession>();
  const refreshReplySession = new WeakMap<object, RpcSession>();
  const currentWorkspaceBasisEntry = (
    environmentId: EnvironmentId,
    instanceId: ProviderInstanceId,
  ) => workspaceBasisGenerations.get(environmentId)?.get(instanceId);
  const currentWorkspaceBasisGeneration = (
    environmentId: EnvironmentId,
    instanceId: ProviderInstanceId,
  ): number =>
    currentWorkspaceBasisEntry(environmentId, instanceId)?.generation ??
    environmentLiveConfigCount.get(environmentId) ??
    0;
  const observeLiveWorkspaceBasis = (
    environmentId: EnvironmentId,
    config: ServerConfig,
    session: RpcSession | undefined,
  ) => {
    if (session !== undefined) {
      let seen = seenLiveConfigSessions.get(environmentId);
      if (seen === undefined) {
        seen = new WeakSet();
        seenLiveConfigSessions.set(environmentId, seen);
      }
      seen.add(session);
      latestLiveConfigSession.set(environmentId, session);
    }
    if (config.environment.capabilities.providerWorkspaceSnapshotsOnDemand !== true) return;
    const liveCount = (environmentLiveConfigCount.get(environmentId) ?? 0) + 1;
    environmentLiveConfigCount.set(environmentId, liveCount);
    let byInstance = workspaceBasisGenerations.get(environmentId);
    if (byInstance === undefined) {
      byInstance = new Map();
      workspaceBasisGenerations.set(environmentId, byInstance);
    }
    const present = new Set<ProviderInstanceId>();
    for (const provider of config.providers) {
      present.add(provider.instanceId);
      const nextBasis = snapshotBasis(provider);
      const existing = byInstance.get(provider.instanceId);
      if (existing === undefined) {
        // R37 + R38: First live observation uses generation 1 ONLY when present in the very first
        // live config (`liveCount === 1`). A provider absent on earlier live configs starts at
        // generation 2 so bootstrap -> absent -> A can never be mistaken for an unchanged first live.
        byInstance.set(provider.instanceId, {
          basis: nextBasis,
          provider,
          generation: liveCount === 1 ? 1 : 2,
          session,
        });
      } else if (!Equal.equals(existing.basis, nextBasis)) {
        existing.basis = nextBasis;
        existing.provider = provider;
        existing.generation += 1;
        existing.session = session;
      } else {
        existing.provider = provider;
        existing.session = session;
      }
    }
    for (const [instanceId, existing] of byInstance) {
      if (!present.has(instanceId)) {
        existing.session = session;
        if (existing.basis !== undefined) {
          existing.basis = undefined;
          existing.provider = undefined;
          existing.generation += 1;
        }
      }
    }
  };
  const configProjectionFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) =>
        serverConfigStateChanges(
          environmentId,
          {
            ...(options.omitKeybindings === true ? { omitKeybindings: true } : {}),
            ...(options.environmentThemes === true ? { environmentThemes: true } : {}),
            ...(options.usageLimitSources === true ? { usageLimitSources: true } : {}),
            ...(options.hostPressure === true ? { hostPressure: true } : {}),
            ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
            ...(options.providerCatalogsOnDemand === true
              ? { providerCatalogsOnDemand: true }
              : {}),
            ...(options.providerCatalogDigests === true ? { providerCatalogDigests: true } : {}),
            ...(options.providerStatusDeltas === true ? { providerStatusDeltas: true } : {}),
            ...(options.modelCapabilityProfiles === true ? { modelCapabilityProfiles: true } : {}),
          },
          // Scoped to the stream, which restarts with every new session.
          AtomRegistry.toStream(get.registry, fetchedMachineCatalogsAtom(environmentId)),
          // R39 + R53: Advance basis generations and prune invalidated workspace snapshots inside
          // the serialized config writer ONLY on genuine server config pushes (never local catalog merges).
          (liveConfig, session) => {
            observeLiveWorkspaceBasis(environmentId, liveConfig, session);
            get.registry.update(fetchedWorkspaceSnapshotsAtom(environmentId), (current) =>
              pruneInvalidatedWorkspaceSnapshots(current, liveConfig, session),
            );
          },
        ),
      )
      .pipe(
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-data:server:config-projection:${environmentId}`),
      ),
  );
  const configProjection = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerConfig>;
  }) => configProjectionFamily(target.environmentId);
  const emptyConfigAtom = Atom.make<ServerConfig | null>(null).pipe(
    Atom.withLabel("environment-data:server:config:empty"),
  );
  const configValueAtom = Atom.family((environmentId: EnvironmentId | null) => {
    if (environmentId === null) {
      return emptyConfigAtom;
    }
    let previousProviders: ServerConfig["providers"] | undefined;
    const invalidatedEntries = new WeakSet<FetchedWorkspaceSnapshot>();
    const promotedEntries = new WeakSet<FetchedWorkspaceSnapshot>();
    return Atom.make((get): ServerConfig | null => {
      const projection = AsyncResult.getOrElse(
        get(configProjection({ environmentId, input: {} })),
        () => null,
      );
      const initialConfig = get(options.initialConfigValueAtom(environmentId));
      const config = resolveServerConfigValue(projection, initialConfig);
      if (config === null) return null;
      const isAuthoritativeConfig =
        projection?.source === "live" || (projection === null && initialConfig !== null);
      const fetched = get(fetchedWorkspaceSnapshotsAtom(environmentId));
      let eligible = fetched;
      if (
        fetched.length > 0 &&
        config.environment.capabilities.providerWorkspaceSnapshotsOnDemand === true
      ) {
        const providerByInstance = new Map(
          config.providers.map((provider) => [provider.instanceId, provider] as const),
        );
        eligible = fetched.filter((entry) => {
          if (invalidatedEntries.has(entry)) return false;
          const currentProvider = providerByInstance.get(entry.instanceId);
          const currentBasis =
            currentProvider === undefined ? undefined : snapshotBasis(currentProvider);
          if (currentBasis !== undefined && Equal.equals(entry.basis, currentBasis)) {
            if (entry.prePushBasis !== undefined || entry.pendingRevision !== undefined) {
              promotedEntries.add(entry);
            }
            return true;
          }
          if (
            currentProvider !== undefined &&
            !promotedEntries.has(entry) &&
            isPendingRevisionAheadOf(entry, currentProvider)
          ) {
            return false;
          }
          if (
            currentBasis !== undefined &&
            entry.prePushBasis !== undefined &&
            !promotedEntries.has(entry) &&
            Equal.equals(entry.prePushBasis, currentBasis)
          ) {
            return false;
          }
          // R36 + R47 + R50 + R51: Only permanently invalidate against authoritative session/live
          // config, never against stale persisted bootstrap cache before the live stream arrives,
          // and never when `configProjection` is lagging 1 microtask behind a live basis already
          // accepted by `onLiveConfig`.
          const latestLiveEntry = currentWorkspaceBasisEntry(environmentId, entry.instanceId);
          const latestLiveBasis = latestLiveEntry?.basis;
          const awaitingNewSessionSnapshot =
            entry.pendingSession !== undefined &&
            entry.pendingSession !== latestLiveConfigSession.get(environmentId) &&
            seenLiveConfigSessions.get(environmentId)?.has(entry.pendingSession) !== true;
          const matchesPendingLiveProjection =
            awaitingNewSessionSnapshot ||
            (latestLiveBasis !== undefined && Equal.equals(entry.basis, latestLiveBasis)) ||
            (!promotedEntries.has(entry) &&
              isPendingRevisionAheadOf(entry, latestLiveEntry?.provider));
          if (isAuthoritativeConfig && !matchesPendingLiveProjection) {
            invalidatedEntries.add(entry);
          }
          return false;
        });
      }
      const merged = withFetchedWorkspaceSnapshots(config, eligible);
      if (merged === config) return config;
      // Keep provider identities stable across config events; the projection already reuses the rest.
      previousProviders = reuseUnchanged(previousProviders, merged.providers);
      return { ...merged, providers: previousProviders };
    }).pipe(Atom.withLabel(`environment-data:server:config:${environmentId}`));
  });
  const updateStateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      serverUpdateStateForServerVersion(
        get(serverUpdateStateAtom(environmentId)),
        get(configValueAtom(environmentId))?.environment.serverVersion ?? null,
      ),
    ).pipe(Atom.withLabel(`environment-data:server:update-state-value:${environmentId}`)),
  );
  const updateStateAtom = (environmentId: EnvironmentId | null) =>
    environmentId === null ? EMPTY_SERVER_UPDATE_STATE_ATOM : updateStateValueAtom(environmentId);
  const updateServer = createRuntimeCommand<
    EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
    E,
    ServerUpdateTarget,
    ServerSelfUpdateResult,
    unknown
  >(runtime, {
    label: "environment-data:server:update-server",
    scheduler: updateScheduler,
    concurrency: configConcurrency,
    execute: Effect.fn("ServerUpdate.updateServer")(function (target, atomRegistry) {
      const stateAtom = serverUpdateStateAtom(target.environmentId);
      let targetVersion = target.input.targetVersion;
      let fromVersion =
        atomRegistry.get(configValueAtom(target.environmentId))?.environment.serverVersion ??
        targetVersion;
      let currentStage: ServerUpdateStage = "downloading";
      let desktopCommitLostTransport = false;
      atomRegistry.set(stateAtom, {
        status: "running",
        stage: currentStage,
        fromVersion,
        targetVersion,
      });

      return Effect.gen(function* () {
        const environmentRegistry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const desktopCommitStarting = yield* Deferred.make<void>();
        const desktopReconnectObserverArmed = yield* Deferred.make<void>();
        const desktopReconnected = yield* Deferred.make<void>();
        let accepting: { readonly session: RpcSession; readonly at: string } | undefined;
        let acceptedAt: string | undefined;
        // The baseline only describes the accepting process if the request rides its session,
        // so the session read here is the one the request is sent on.
        const acceptingSession = currentSession().pipe(
          Effect.tap((session) =>
            Effect.sync(() => {
              acceptedAt = accepting?.session === session ? accepting.at : undefined;
            }),
          ),
        );
        yield* Deferred.await(desktopCommitStarting).pipe(
          Effect.andThen(
            environmentRegistry.stateChanges(target.environmentId).pipe(
              Stream.tap(() => Deferred.succeed(desktopReconnectObserverArmed, undefined)),
              Stream.dropWhile((state) => state.phase === "connected"),
              Stream.filter((state) => state.phase === "connected"),
              Stream.runHead,
            ),
          ),
          Effect.andThen(Deferred.succeed(desktopReconnected, undefined)),
          Effect.forkChild,
        );
        const result = yield* configScheduler.schedule(
          atomRegistry,
          configConcurrency,
          target,
          Effect.gen(function* () {
            const currentConfig = atomRegistry.get(configValueAtom(target.environmentId));
            fromVersion = currentConfig?.environment.serverVersion ?? targetVersion;
            atomRegistry.set(stateAtom, {
              status: "running",
              stage: currentStage,
              fromVersion,
              targetVersion,
            });
            // Only launcher updates carry an updateId. Read before the request so a ready from
            // after it can never pose as the accepting process.
            if (currentConfig?.environment.capabilities.serverSelfUpdate === "boot-service") {
              accepting = yield* environmentRegistry
                .followStream(
                  target.environmentId,
                  subscribeDynamicWithSession(WS_METHODS.subscribeServerLifecycle, () =>
                    Effect.succeed({}),
                  ),
                )
                .pipe(
                  Stream.filter(
                    (entry): entry is readonly [RpcSession, ServerLifecycleStreamReadyEvent] =>
                      entry[1].type === "ready",
                  ),
                  Stream.map(([session, ready]) => ({ session, at: ready.payload.at })),
                  Stream.runHead,
                  Effect.timeoutOption(SERVER_UPDATE_ACCEPTING_READY_TIMEOUT),
                  Effect.map((head) => Option.getOrUndefined(Option.flatten(head))),
                  Effect.orElseSucceed(() => undefined),
                );
            }

            const supportsProgress =
              currentConfig?.environment.capabilities.serverSelfUpdateProgress === true;
            const updateResult: ServerSelfUpdateResult = supportsProgress
              ? yield* Effect.gen(function* () {
                  let receivedProgress = false;
                  const terminal = yield* Ref.make<Option.Option<ServerSelfUpdateResult>>(
                    Option.none(),
                  );
                  const streamExit = yield* environmentRegistry
                    .runStream(
                      target.environmentId,
                      Stream.unwrap(
                        acceptingSession.pipe(
                          Effect.map((session) =>
                            runStreamInSession(
                              session,
                              WS_METHODS.serverUpdateServerWithProgress,
                              target.input,
                            ),
                          ),
                        ),
                      ),
                    )
                    .pipe(
                      Stream.runForEach((event) =>
                        Effect.sync(() => {
                          receivedProgress ||= event.type === "progress";
                          const state = serverUpdateStateForProgressEvent(
                            fromVersion,
                            targetVersion,
                            event,
                          );
                          currentStage = state.stage;
                          atomRegistry.set(stateAtom, state);
                        }).pipe(
                          Effect.andThen(
                            event.type === "complete"
                              ? Ref.set(terminal, Option.some(event.result))
                              : Effect.void,
                          ),
                        ),
                      ),
                      Effect.exit,
                    );
                  const selfUpdateMethod = currentConfig?.environment.capabilities.serverSelfUpdate;
                  // Desktop preparation needs its terminal commit token.
                  const accepted =
                    receivedProgress &&
                    (selfUpdateMethod === "boot-service" || selfUpdateMethod === "respawn")
                      ? { targetVersion, method: selfUpdateMethod }
                      : undefined;
                  return yield* resolveServerUpdateProgressResult(
                    targetVersion,
                    yield* Ref.get(terminal),
                    streamExit,
                    accepted,
                  );
                })
              : yield* Effect.gen(function* () {
                  const selfUpdateMethod = currentConfig?.environment.capabilities.serverSelfUpdate;
                  const exit = yield* environmentRegistry
                    .run(
                      target.environmentId,
                      acceptingSession.pipe(
                        Effect.flatMap((session) =>
                          requestInSession(session, WS_METHODS.serverUpdateServer, target.input),
                        ),
                      ),
                    )
                    .pipe(Effect.exit);
                  if (Exit.isSuccess(exit)) {
                    return exit.value;
                  }
                  if (
                    (selfUpdateMethod === "boot-service" || selfUpdateMethod === "respawn") &&
                    isLegacyUpdateHandoffLoss(exit.cause)
                  ) {
                    // Older servers can tear down the transport before their
                    // unary acknowledgement arrives. Treat only that transport
                    // loss as a handoff, then prove it by waiting for target ready.
                    return { targetVersion, method: selfUpdateMethod };
                  }
                  return yield* Effect.failCause(exit.cause);
                });

            if (
              updateResult.method === "desktop-app" &&
              updateResult.desktopUpdateToken !== undefined
            ) {
              yield* Deferred.succeed(desktopCommitStarting, undefined);
              yield* Deferred.await(desktopReconnectObserverArmed);
              const commitExit = yield* environmentRegistry
                .run(
                  target.environmentId,
                  request(WS_METHODS.serverCommitDesktopUpdate, {
                    requestId: updateResult.desktopUpdateToken,
                  }),
                )
                .pipe(Effect.exit);
              if (Exit.isFailure(commitExit) && !isLegacyUpdateHandoffLoss(commitExit.cause)) {
                return yield* Effect.failCause(commitExit.cause);
              }
              desktopCommitLostTransport = Exit.isFailure(commitExit);
            }

            targetVersion = updateResult.targetVersion;

            currentStage = "resuming";
            atomRegistry.set(stateAtom, {
              status: "running",
              stage: currentStage,
              fromVersion,
              targetVersion,
              ...(updateResult.updateId === undefined ? {} : { updateId: updateResult.updateId }),
            });
            return updateResult;
          }).pipe(Effect.mapError(localizeServerSelfUpdateError)),
        );

        // A track switch's desktop host already on its track's newest build only saved the
        // track; nothing restarts.
        if (
          result.method === "desktop-app" &&
          result.desktopUpdateToken === undefined &&
          result.targetVersion === fromVersion
        ) {
          atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
          return result;
        }

        yield* nudgeReconnectDuringUpdateRestart({
          stateChanges: environmentRegistry.stateChanges(target.environmentId),
          retryNow: environmentRegistry.retryNow(target.environmentId),
        }).pipe(Effect.forkChild);

        if (result.method === "desktop-app" && desktopCommitLostTransport) {
          yield* Deferred.await(desktopReconnected).pipe(
            Effect.timeout(SERVER_UPDATE_RESUME_TIMEOUT),
          );
        }

        const waitForReady = environmentRegistry
          .followStream(target.environmentId, subscribe(WS_METHODS.subscribeServerLifecycle, {}))
          .pipe(
            Stream.filter(
              (event): event is ServerLifecycleStreamReadyEvent =>
                event.type === "ready" && matchesServerUpdateResumeEvent(result, event, acceptedAt),
            ),
            Stream.runHead,
            Effect.timeoutOption(SERVER_UPDATE_RESUME_TIMEOUT),
            Effect.map(Option.flatten),
          );
        const nextReady = waitForReady.pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                new ServerUpdateResumeTimeoutError({
                  environmentId: target.environmentId,
                  targetVersion,
                }),
              onSome: Effect.succeed,
            }),
          ),
        );
        const desktopUpdateToken = result.desktopUpdateToken;
        const resumed =
          result.method === "desktop-app" && desktopUpdateToken !== undefined
            ? yield* waitForDesktopUpdateTarget(
                result.targetVersion,
                nextReady,
                runDesktopCommitWithReconnectObserver(
                  environmentRegistry.stateChanges(target.environmentId),
                  environmentRegistry
                    .run(
                      target.environmentId,
                      request(WS_METHODS.serverCommitDesktopUpdate, {
                        requestId: desktopUpdateToken,
                      }),
                    )
                    .pipe(Effect.asVoid),
                ),
              )
            : yield* nextReady;
        yield* validateServerUpdateReadyEvent(result, resumed);

        atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
        return result;
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) {
              return;
            }
            if (Cause.hasInterruptsOnly(exit.cause)) {
              atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
              return;
            }
            atomRegistry.set(stateAtom, {
              status: "failed",
              stage: currentStage,
              fromVersion,
              targetVersion,
              ...serverUpdateFailure(Cause.squash(exit.cause)),
            });
          }),
        ),
      );
    }),
  });
  const settingsValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(configValueAtom(environmentId))?.settings ?? null).pipe(
      Atom.withLabel(`environment-data:server:settings:${environmentId}`),
    ),
  );
  const hiddenThreadTagsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      if (settings?.hideTaggedThreads !== true) return null;
      // Tags are trimmed on write; trim hand-edited entries so " private" still matches.
      const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
      return tags.length > 0 ? tags : null;
    }).pipe(
      // Trimming makes a new array on every settings push; keep equal lists stable.
      Atom.withEquality(
        (a: ReadonlyArray<string> | null, b: ReadonlyArray<string> | null) =>
          a === b ||
          (a !== null &&
            b !== null &&
            a.length === b.length &&
            a.every((tag, index) => tag === b[index])),
      ),
      Atom.withLabel(`environment-data:server:hidden-thread-tags:${environmentId}`),
    ),
  );
  const usagePricesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const overrides = get(settingsValueAtom(environmentId))?.usagePriceOverrides ?? {};
      // Only changed prices should trigger another transcript scan. Settings
      // snapshots can recreate the same mapping in a different property order.
      return JSON.stringify(
        Object.keys(overrides)
          .sort()
          .map((model) => {
            const price = overrides[model]!;
            return [
              model,
              price.inputCostPerMillionTokens,
              price.outputCostPerMillionTokens,
              price.cacheReadCostPerMillionTokens,
              price.cacheWriteCostPerMillionTokens,
            ];
          }),
      );
    }).pipe(Atom.withLabel(`environment-data:server:usage-prices:${environmentId}`)),
  );
  const usageScanSettingsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      const aliases = settings?.usageModelAliases ?? {};
      const instances = settings?.providerInstances ?? {};
      return JSON.stringify([
        get(usagePricesAtom(environmentId)),
        Object.keys(aliases)
          .sort()
          .map((model) => [model, aliases[model]]),
        // The server scans only enabled instances whose usage access is allowed.
        Object.entries(instances)
          .map(([id, instance]) => [
            id,
            resolveProviderInstanceEnabled(instance),
            instance.usageAccess,
          ])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      ]);
    }).pipe(Atom.withLabel(`environment-data:server:usage-scan-settings:${environmentId}`)),
  );
  // Settings snapshots rebuild the filter object; only a changed filter should touch the Usage tab.
  const usageModelFilterAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(settingsValueAtom(environmentId))?.usageModelFilter).pipe(
      Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      Atom.withLabel(`environment-data:server:usage-model-filter:${environmentId}`),
    ),
  );
  const providersValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(configValueAtom(environmentId))?.providers ?? null).pipe(
      Atom.withLabel(`environment-data:server:providers:${environmentId}`),
    ),
  );
  // Changes whenever what the tool list reads does: settings or the providers' skill scans.
  const toolsListInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => [
      get(settingsValueAtom(environmentId)),
      get(providersValueAtom(environmentId)),
    ]),
  );
  const mcpGatewayInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => [
      get(settingsValueAtom(environmentId)),
      get(mcpGatewayRevision(environmentId)),
    ]),
  );
  // Only which servers sit at which addresses, and sign-ins, change an icon; other settings don't.
  const mcpServerIconInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const servers = get(settingsValueAtom(environmentId))?.mcpServers ?? {};
      const addresses = Object.entries(servers)
        .map(([name, config]) =>
          config.transport.type === "http" ? `${name} ${config.transport.url}` : name,
        )
        .sort()
        .join("\n");
      return `${get(mcpGatewayRevision(environmentId))}\n${addresses}`;
    }),
  );
  const bumpMcpGateway = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => bumpMcpGatewayRevision(registry, environmentId));
  const welcomeStateFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(serverWelcomeStateChanges(environmentId), { initialValue: null })
      .pipe(
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-data:server:welcome-state:${environmentId}`),
      ),
  );
  const welcomeFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const result = get(welcomeStateFamily(environmentId));
      if (result._tag !== "Success") return result;
      return result.value === null
        ? AsyncResult.initial<ServerLifecycleWelcomePayload, never>(result.waiting)
        : AsyncResult.success(result.value, result);
    }).pipe(Atom.withLabel(`environment-data:server:welcome:${environmentId}`)),
  );
  const databaseStorage = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:database-storage",
    tag: WS_METHODS.serverGetDatabaseStorage,
    idleTtlMs: 0,
  });
  // Keyed by a JSON array of environment ids so one notice can list every machine.
  const databaseCompactionRecommendations = Atom.family((environmentIdsKey: string) => {
    const sources = (JSON.parse(environmentIdsKey) as EnvironmentId[]).map((environmentId) => ({
      environmentId,
      atom: databaseStorage({ environmentId, input: {} }),
    }));
    return Atom.make((get) =>
      sources
        .flatMap(({ environmentId, atom }) => {
          const result = get(atom);
          return result._tag === "Success" &&
            result.value !== null &&
            shouldRecommendDatabaseCompaction(result.value)
            ? [{ environmentId, status: result.value }]
            : [];
        })
        .sort((left, right) => right.status.reclaimableBytes - left.status.reclaimableBytes),
    ).pipe(
      Atom.withLabel(
        `environment-data:server:database-compaction-recommendations:${environmentIdsKey}`,
      ),
    );
  });
  const workflowsLive = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:workflows:live",
    // Asks for what changed after the first list; a server older than that sends whole lists.
    subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.workflowsSubscribe>) =>
      subscribe(WS_METHODS.workflowsSubscribe, { ...input, changes: true }).pipe(
        Stream.mapAccum(
          (): WorkflowRunsSnapshot | undefined => undefined,
          (snapshot, update) => {
            const next = applyWorkflowRunsUpdate(snapshot, update);
            return [next, [next]] as const;
          },
        ),
      ),
  });
  const liveWorkflowSnapshot = (environmentId: EnvironmentId) => {
    const live = workflowsLive({ environmentId, input: {} });
    return (get: Atom.AtomContext) => Option.getOrUndefined(AsyncResult.value(get(live)));
  };
  // Keyed by a JSON array of environment ids, like the compaction notice, to read them as one.
  const workflowsLiveAcross = Atom.family((environmentIdsKey: string) => {
    const sources = (JSON.parse(environmentIdsKey) as EnvironmentId[]).map((environmentId) => ({
      environmentId,
      atom: workflowsLive({ environmentId, input: {} }),
    }));
    return Atom.make((get) =>
      sources.map(({ environmentId, atom }) => ({ environmentId, result: get(atom) })),
    ).pipe(Atom.withLabel(`environment-data:server:workflows:live-across:${environmentIdsKey}`));
  });
  // One change of a run or file at a time per target, so a double click does not act twice.
  const workflowRunConcurrency = {
    mode: "singleFlight" as const,
    key: ({ environmentId, input }: { environmentId: EnvironmentId; input: { runId: string } }) =>
      JSON.stringify([environmentId, input.runId]),
  };
  const workflowDefinitionScheduler = createAtomCommandScheduler();
  const workflowDefinitionConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: EnvironmentId; input: { name: string } }) =>
      JSON.stringify([environmentId, input.name]),
  };
  const welcome = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
  }) => welcomeFamily(target.environmentId);
  const updateSettings = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:server:update-settings",
    tag: WS_METHODS.serverUpdateSettings,
    scheduler: configScheduler,
    concurrency: configConcurrency,
  });

  return {
    clientSettingsLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:client-settings:live",
      tag: WS_METHODS.clientSettingsSubscribe,
    }),
    updateClientSettings: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:client-settings:update",
      tag: WS_METHODS.clientSettingsUpdate,
      scheduler: configScheduler,
      concurrency: configConcurrency,
      execute: (input) =>
        requestGuarded(WS_METHODS.clientSettingsUpdate, {
          ...input,
          patch: pickSyncedClientPatch(input.patch),
        }),
    }),
    composerDraftsLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:composer-drafts:live",
      tag: WS_METHODS.composerDraftsSubscribe,
      transform: Stream.scan(
        () => EMPTY_ENVIRONMENT_COMPOSER_DRAFTS_STATE,
        applyComposerDraftsStreamEvent,
      ),
    }),
    syncComposerDrafts: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:composer-drafts:sync",
      tag: WS_METHODS.composerDraftsSync,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    getWebPushPublicKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:web-push:public-key",
      tag: WS_METHODS.webPushGetPublicKey,
    }),
    subscribeWebPush: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:web-push:subscribe",
      tag: WS_METHODS.webPushSubscribe,
    }),
    unsubscribeWebPush: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:web-push:unsubscribe",
      tag: WS_METHODS.webPushUnsubscribe,
    }),
    configValueAtom,
    runStorageCleanup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:run-storage-cleanup",
      tag: WS_METHODS.serverRunStorageCleanup,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    databaseStorage,
    databaseCompactionRecommendations,
    reclaimDatabaseSpace: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:reclaim-database-space",
      tag: WS_METHODS.serverReclaimDatabaseSpace,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    storageCleanupReport: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:storage-cleanup-report",
      tag: WS_METHODS.serverGetStorageCleanupReport,
      idleTtlMs: 0,
    }),
    updateStateAtom,
    settingsValueAtom,
    hiddenThreadTagsAtom,
    usageModelFilterAtom,
    providersValueAtom,
    /** A thread's MCP servers and skills; `enabled` reads its overrides as of the last fetch. */
    toolsList: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:tools-list",
      tag: WS_METHODS.toolsList,
      refreshTrigger: ({ environmentId }) => toolsListInputs(environmentId),
    }),
    /** The environment's MCP servers as the Labs gateway sees them, sign-in state included. */
    mcpGatewayServers: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:mcp-gateway-servers",
      tag: WS_METHODS.mcpGatewayServers,
      refreshTrigger: ({ environmentId }) => mcpGatewayInputs(environmentId),
    }),
    /**
     * Each server's icon by name, fetched once per environment and shared by every transcript row
     * that names the server, so no tool row carries one.
     */
    mcpServerIcons: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:mcp-server-icons",
      tag: WS_METHODS.mcpServerIcons,
      refreshTrigger: ({ environmentId }) => mcpServerIconInputs(environmentId),
    }),
    /** Servers the environment's agents load from their own configs. */
    agentMcpServers: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:agent-mcp-servers",
      tag: WS_METHODS.toolsAgentMcpServers,
    }),
    mcpGatewaySignInStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:mcp-gateway-sign-in-start",
      tag: WS_METHODS.mcpGatewaySignInStart,
    }),
    mcpGatewaySignInComplete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:mcp-gateway-sign-in-complete",
      tag: WS_METHODS.mcpGatewaySignInComplete,
      onSuccess: ({ environmentId }, registry) => bumpMcpGateway(registry, environmentId),
    }),
    mcpGatewaySignOut: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:mcp-gateway-sign-out",
      tag: WS_METHODS.mcpGatewaySignOut,
      onSuccess: ({ environmentId }, registry) => bumpMcpGateway(registry, environmentId),
    }),
    providerAuthState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:provider:auth-state",
      tag: WS_METHODS.providerAuthSubscribe,
      idleTtlMs: 0,
    }),
    startProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-start",
      tag: WS_METHODS.providerAuthStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    respondProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-respond",
      tag: WS_METHODS.providerAuthRespond,
    }),
    completeProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-complete",
      tag: WS_METHODS.providerAuthComplete,
    }),
    chatGptReconnectProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:chatgpt:reconnect-profile",
      tag: WS_METHODS.chatGptReconnectProfile,
    }),
    chatGptImportProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:chatgpt:import-profile",
      tag: WS_METHODS.chatGptImportProfile,
    }),
    chatGptHandoffState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:chatgpt:handoff",
      sensitiveInput: true,
      // OAuth must not be replayed when the connection recovers.
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.chatGptHandoffSubscribe>) =>
        runStream(WS_METHODS.chatGptHandoffSubscribe, input),
      idleTtlMs: 0,
    }),
    cancelProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-cancel",
      tag: WS_METHODS.providerAuthCancel,
    }),
    removeProviderAuthMethod: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-remove-method",
      tag: WS_METHODS.providerAuthRemoveMethod,
    }),
    logoutProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-logout",
      tag: WS_METHODS.providerAuthLogout,
    }),
    providerInstallState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:provider:install-state",
      tag: WS_METHODS.providerInstallSubscribe,
      idleTtlMs: 0,
    }),
    startProviderInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-start",
      tag: WS_METHODS.providerInstallStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    cancelProviderInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-cancel",
      tag: WS_METHODS.providerInstallCancel,
    }),
    removeProviderInstallation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-remove",
      tag: WS_METHODS.providerInstallRemove,
    }),
    // Short-lived so opening a mode picker shows a setting changed a moment ago.
    providerRuntimeModeLimits: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:provider-runtime-mode-limits",
      tag: WS_METHODS.serverGetProviderRuntimeModeLimits,
      staleTimeMs: 5_000,
    }),
    traceDiagnostics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:trace-diagnostics",
      tag: WS_METHODS.serverGetTraceDiagnostics,
    }),
    npmRelease: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:npm-release",
      tag: WS_METHODS.serverGetNpmRelease,
      staleTimeMs: 60_000,
      refreshIntervalMs: 5 * 60_000,
    }),
    processDiagnostics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:process-diagnostics",
      tag: WS_METHODS.serverGetProcessDiagnostics,
    }),
    hostResources: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:host-resources",
      idleTtlMs: 0,
      staleTimeMs: 5_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources>) =>
        request(WS_METHODS.serverGetHostResources, input).pipe(Effect.timeout("5 seconds")),
    }),
    /** The same snapshot, refreshed while a thread's details card shows machine load. */
    liveHostResources: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:live-host-resources",
      idleTtlMs: 0,
      staleTimeMs: 5_000,
      refreshIntervalMs: 5_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources>) =>
        request(WS_METHODS.serverGetHostResources, input).pipe(Effect.timeout("5 seconds")),
    }),
    processResourceHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:process-resource-history",
      tag: WS_METHODS.serverGetProcessResourceHistory,
      staleTimeMs: 5_000,
      refreshIntervalMs: 5_000,
      idleTtlMs: 0,
    }),
    scheduledTaskWebhookDeliveries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:webhook-deliveries",
      tag: WS_METHODS.scheduledTasksListWebhookDeliveries,
    }),
    scheduledTaskWebhookDelivery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:webhook-delivery",
      tag: WS_METHODS.scheduledTasksGetWebhookDelivery,
    }),
    workflowsLive,
    workflowsLiveAcross,
    workflowRun: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:workflows:run",
      tag: WS_METHODS.workflowsGet,
      refreshTrigger: ({ environmentId, input }) => {
        const snapshot = liveWorkflowSnapshot(environmentId);
        return Atom.make((get) => workflowRunRefreshKey(snapshot(get), input.runId));
      },
      isFinal: (detail) => detail.run.endedAt !== null,
    }),
    // Read when an item's view opens: the live list holds only the newest runs of every subject.
    workflowRunsAbout: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:workflows:about",
      tag: WS_METHODS.workflowsAbout,
    }),
    // Read again whenever the server loads the files or finds them wrong, which `revision` says.
    workflowDefinition: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:workflows:definition",
      tag: WS_METHODS.workflowsGetDefinition,
      refreshTrigger: ({ environmentId }) => {
        const snapshot = liveWorkflowSnapshot(environmentId);
        return Atom.make((get) => snapshot(get)?.definition?.revision);
      },
    }),
    scheduledTasksLive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:scheduled-tasks:live",
      tag: WS_METHODS.scheduledTasksSubscribe,
    }),
    // A cold transcript scan is measured in seconds, so persist settled daily summaries
    // locally and keep results warm across window switches and revisits. Automatic reads
    // allow the server to reuse a recent superset scan; explicit Refresh forces a fresh scan.
    usageSummary: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:usage-summary",
      tag: WS_METHODS.serverGetUsageSummary,
      persistence: usageSummaryPersistence,
      staleTimeMs: USAGE_STALE_TIME_MS,
      idleTtlMs: USAGE_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }) => usageScanSettingsAtom(environmentId),
      execute: Effect.fn("serverEnvironment.usageSummary")(function* (input, emit, previous) {
        const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const forced = forcedFreshUsageEnvironments.delete(target.environmentId);
        const { maxStaleMs: requestedMaxStaleMs, ...baseInput } = input;
        const readInput = forced
          ? baseInput
          : { ...baseInput, maxStaleMs: requestedMaxStaleMs ?? USAGE_MAX_STALE_MS };
        const followUpInput = forced
          ? { ...baseInput, awaitRefresh: true }
          : {
              ...baseInput,
              awaitRefresh: true,
              maxStaleMs: requestedMaxStaleMs ?? USAGE_MAX_STALE_MS,
            };
        const settled = (summary: UsageSummary) =>
          !summary.sources.some((source) => source.refreshing === true);
        const read = request(WS_METHODS.serverGetUsageSummary, readInput).pipe(
          Effect.filterOrElse(settled, (summary) =>
            emit(summary).pipe(
              Effect.andThen(request(WS_METHODS.serverGetUsageSummary, followUpInput)),
              Effect.catch((error) =>
                Effect.logWarning("Could not refresh slow usage sources.").pipe(
                  Effect.annotateLogs({ ...safeErrorLogAttributes(error) }),
                  Effect.as(summary),
                ),
              ),
            ),
          ),
        );
        if (Option.isSome(previous) || forced) return yield* read;
        return yield* request(WS_METHODS.serverGetUsageSummary, {
          ...input,
          provisional: true,
        }).pipe(
          Effect.matchEffect({
            // The saved answer only speeds things up; without it the plain read still answers.
            onFailure: () => read,
            onSuccess: (saved) =>
              settled(saved) ? Effect.succeed(saved) : emit(saved).pipe(Effect.andThen(read)),
          }),
        );
      }),
    }),
    resourceTelemetry: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:resource-telemetry",
      tag: WS_METHODS.subscribeResourceTelemetry,
      idleTtlMs: 0,
    }),
    resourceTelemetryHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:resource-telemetry-history",
      tag: WS_METHODS.serverGetResourceTelemetryHistory,
      staleTimeMs: 5_000,
      refreshIntervalMs: 5_000,
      idleTtlMs: 0,
    }),
    searchAcpRegistry: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:acp-registry:search",
      tag: WS_METHODS.serverSearchAcpRegistry,
      // Reopening Add provider reuses recent results. Submitting the same search asks the
      // server again, which reuses a Registry index fetched in the last five minutes.
      staleTimeMs: 5 * 60_000,
    }),
    configProjection,
    welcome,
    updateOutcome: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:update-outcome",
      tag: WS_METHODS.subscribeServerLifecycle,
      transform: (stream) =>
        stream.pipe(
          Stream.filterMap((event) =>
            event.type === "ready" && event.payload.updateOutcome !== undefined
              ? Result.succeed(event.payload.updateOutcome)
              : Result.failVoid,
          ),
        ),
    }),
    legacyThreadMigration: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:legacy-thread-migration",
      tag: WS_METHODS.subscribeServerLifecycle,
      transform: (stream) =>
        stream.pipe(
          Stream.filterMap((event) =>
            event.type === "legacyThreadMigration"
              ? Result.succeed(event.payload)
              : Result.failVoid,
          ),
        ),
    }),
    consumeResetCredit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:consume-reset-credit",
      tag: WS_METHODS.providerConsumeResetCredit,
      concurrency: {
        mode: "singleFlight",
        // Both ids are free-form strings; a delimiter could collide.
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    refreshProviders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:refresh-providers",
      tag: WS_METHODS.serverRefreshProviders,
      // A rescan or A -> B -> A basis transition during the request must reject obsolete replies.
      onStart: ({ environmentId, input }, registry) => ({
        provider: registry
          .get(configValueAtom(environmentId))
          ?.providers.find((provider) => provider.instanceId === input.instanceId),
        generation:
          input.instanceId === undefined
            ? 0
            : currentWorkspaceBasisGeneration(environmentId, input.instanceId),
      }),
      execute: (input, registry, environmentId) => {
        const { instanceId, cwd } = input;
        const provider =
          instanceId === undefined || cwd === undefined
            ? undefined
            : registry
                .get(configValueAtom(environmentId))
                ?.providers.find((candidate) => candidate.instanceId === instanceId);
        // R53: Bind each refresh reply to the exact RpcSession it ran on so new-session replies
        // arriving before their initial config push are distinguished from stale old-session replies.
        return currentSession().pipe(
          Effect.flatMap((session) =>
            requestInSession(session, WS_METHODS.serverRefreshProviders, {
              ...input,
              workspaceSnapshotsOnDemand: true,
              ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
              ...(options.providerCatalogsOnDemand === true
                ? { providerCatalogsOnDemand: true }
                : {}),
              ...(options.omitRefreshedProviders === true ? { omitProviders: true } : {}),
              // The held lists are stale or missing, so the cwd snapshot brings the current ones.
              ...(provider?.catalogDigest !== undefined &&
              provider.loadedCatalogDigest !== provider.catalogDigest
                ? { machineCatalog: true }
                : {}),
            }).pipe(
              Effect.tap((reply) =>
                Effect.sync(() => {
                  refreshReplySession.set(reply, session);
                }),
              ),
            ),
          ),
        );
      },
      onSuccess: ({ environmentId, input }, registry, result, startedState) =>
        Effect.sync(() => {
          const { instanceId, cwd } = input;
          if (instanceId === undefined || cwd === undefined) return;
          const refreshed = result.providers.find((provider) => provider.instanceId === instanceId);
          if (refreshed?.catalogDigest !== undefined) {
            const catalog = {
              instanceId,
              digest: refreshed.catalogDigest,
              slashCommands: refreshed.slashCommands,
              skills: refreshed.skills,
            };
            registry.update(fetchedMachineCatalogsAtom(environmentId), (current) => [
              ...current.filter((entry) => entry.instanceId !== instanceId),
              catalog,
            ]);
          }
          // R36 + R37 + R38 + R47 + R48 + R49 + R50 + R53: Reject delayed replies if a superseding
          // live basis transition or session switch happened after onStart. Replies and pushes are
          // bound to their RpcSession so new-session replies arriving before the new session's
          // initial snapshot wait cleanly while stale old-session replies are unconditionally dropped.
          let recordBasisProvider = refreshed ?? startedState?.provider;
          let prePushProvider: ServerProviderEntry | undefined;
          let pendingRevision: number | undefined;
          let pendingCoverageRevision: number | undefined;
          let pendingFloorRevision: number | undefined;
          let pendingFloorCoverageRevision: number | undefined;
          let pendingSession: RpcSession | undefined;
          let pendingPriorSession: RpcSession | undefined;
          if (startedState !== undefined) {
            const liveEntry = currentWorkspaceBasisEntry(environmentId, instanceId);
            const liveGeneration = currentWorkspaceBasisGeneration(environmentId, instanceId);
            const startedBasis = snapshotBasis(startedState.provider);
            const replySession = refreshReplySession.get(result);
            const liveSession = liveEntry?.session ?? latestLiveConfigSession.get(environmentId);
            const seenSessions = seenLiveConfigSessions.get(environmentId);
            const isSupersededSession =
              replySession !== undefined &&
              liveSession !== undefined &&
              replySession !== liveSession &&
              seenSessions?.has(replySession) === true;
            if (isSupersededSession) {
              return;
            }
            const isNewUnseenSession =
              replySession !== undefined &&
              liveSession !== undefined &&
              replySession !== liveSession &&
              seenSessions?.has(replySession) !== true;
            const unchangedFirstLive =
              startedState.generation === 0 &&
              liveGeneration === 1 &&
              liveEntry !== undefined &&
              Equal.equals(liveEntry.basis, startedBasis);
            if (refreshed?.workspaceBasisRevision !== undefined) {
              const replyEpoch = refreshed.workspaceBasisEpoch;
              const replyRev = refreshed.workspaceBasisRevision;
              const replyCov = refreshed.workspaceBasisCoverageRevision ?? 0;
              const liveEpoch = liveEntry?.provider?.workspaceBasisEpoch;
              const liveRev = liveEntry?.provider?.workspaceBasisRevision;
              const liveCov = liveEntry?.provider?.workspaceBasisCoverageRevision ?? 0;
              const refreshedBasis = snapshotBasis(refreshed);
              if (liveEntry !== undefined && liveEntry.basis === undefined && !isNewUnseenSession) {
                // Provider was removed on the live config stream.
                return;
              }
              if (liveRev !== undefined) {
                if (isNewUnseenSession) {
                  recordBasisProvider = refreshed;
                  prePushProvider = liveEntry?.provider;
                  pendingRevision = replyRev;
                  pendingCoverageRevision = replyCov;
                  pendingFloorRevision = 0;
                  pendingFloorCoverageRevision = 0;
                  pendingSession = replySession;
                  pendingPriorSession = liveSession;
                } else if (replyEpoch !== liveEpoch) {
                  return;
                } else if (replyRev < liveRev || replyCov < liveCov) {
                  // R63: Reply is strictly older or concurrent with a live advancement on either
                  // component `(workspaceBasisRevision, workspaceBasisCoverageRevision)`.
                  return;
                } else if (replyRev === liveRev && replyCov === liveCov) {
                  if (!Equal.equals(liveEntry?.basis, refreshedBasis)) {
                    return;
                  }
                  recordBasisProvider = refreshed;
                } else {
                  // Reply is strictly ahead on `(revision, coverageRevision)` (e.g. C reply before B/C pushes).
                  recordBasisProvider = refreshed;
                  prePushProvider = liveEntry?.provider ?? startedState.provider;
                  pendingRevision = replyRev;
                  pendingCoverageRevision = replyCov;
                  pendingFloorRevision = liveRev;
                  pendingFloorCoverageRevision = liveCov;
                }
              } else {
                const sameStartedEpoch = startedState.provider?.workspaceBasisEpoch === replyEpoch;
                const startedRev = sameStartedEpoch
                  ? startedState.provider?.workspaceBasisRevision
                  : undefined;
                const startedCov = sameStartedEpoch
                  ? (startedState.provider?.workspaceBasisCoverageRevision ?? 0)
                  : 0;
                if (startedRev !== undefined && (replyRev < startedRev || replyCov < startedCov)) {
                  return;
                }
                recordBasisProvider = refreshed;
                if (
                  isNewUnseenSession ||
                  !sameStartedEpoch ||
                  (startedBasis !== undefined && !Equal.equals(startedBasis, refreshedBasis))
                ) {
                  prePushProvider = startedState.provider;
                  pendingRevision = replyRev;
                  pendingCoverageRevision = replyCov;
                  pendingFloorRevision = isNewUnseenSession ? 0 : (startedRev ?? 0);
                  pendingFloorCoverageRevision = isNewUnseenSession ? 0 : startedCov;
                  if (isNewUnseenSession) {
                    pendingSession = replySession;
                    pendingPriorSession = liveSession;
                  }
                }
              }
            } else if (refreshed?.workspaceBasisDigest !== undefined) {
              const refreshedBasis = snapshotBasis(refreshed);
              const basisChanged = !Equal.equals(startedBasis, refreshedBasis);
              const matchesLiveBasis =
                liveEntry !== undefined && Equal.equals(liveEntry.basis, refreshedBasis);
              if (!basisChanged) {
                if (liveGeneration !== startedState.generation && !unchangedFirstLive) {
                  return;
                }
                recordBasisProvider = startedState.provider;
              } else if (matchesLiveBasis) {
                recordBasisProvider = refreshed;
              } else {
                const liveStamp = liveEntry?.provider?.workspaceRescannedAt;
                const replyStamp = refreshed.workspaceRescannedAt;
                const intermediateFreshMachinePush =
                  input.fresh === true &&
                  liveEntry !== undefined &&
                  replyStamp !== undefined &&
                  (liveStamp === undefined || Date.parse(liveStamp) < Date.parse(replyStamp));
                if (
                  liveGeneration !== startedState.generation &&
                  !unchangedFirstLive &&
                  !intermediateFreshMachinePush
                ) {
                  return;
                }
                recordBasisProvider = refreshed;
                prePushProvider = liveEntry?.provider ?? startedState.provider;
              }
            } else {
              let expectedOwnPushProvider: ServerProviderEntry | undefined;
              if (refreshed !== undefined && startedState.provider !== undefined) {
                const sparseReplyCompatible =
                  refreshed.enabled === startedState.provider.enabled &&
                  Equal.equals(
                    providerAuthBasis(refreshed),
                    providerAuthBasis(startedState.provider),
                  ) &&
                  (refreshed.catalogDigest === undefined ||
                    startedState.provider.catalogDigest === undefined ||
                    refreshed.catalogDigest === startedState.provider.catalogDigest);
                if (!sparseReplyCompatible) {
                  return;
                }
                const { workspaceRescannedAt: _prevStamp, ...startedWithoutStamp } =
                  startedState.provider;
                expectedOwnPushProvider = {
                  ...startedWithoutStamp,
                  ...(refreshed.workspaceRescannedAt === undefined
                    ? {}
                    : { workspaceRescannedAt: refreshed.workspaceRescannedAt }),
                };
              } else {
                expectedOwnPushProvider = refreshed;
              }
              const refreshedBasis =
                expectedOwnPushProvider === undefined
                  ? undefined
                  : snapshotBasis(expectedOwnPushProvider);
              const matchesOwnConfigPush =
                liveEntry !== undefined &&
                refreshedBasis !== undefined &&
                liveGeneration === startedState.generation + 1 &&
                !Equal.equals(startedBasis, refreshedBasis) &&
                Equal.equals(liveEntry.basis, refreshedBasis);
              if (
                liveGeneration !== startedState.generation &&
                !unchangedFirstLive &&
                !matchesOwnConfigPush
              ) {
                return;
              }
              if (matchesOwnConfigPush) {
                recordBasisProvider = expectedOwnPushProvider;
              } else if (
                refreshedBasis !== undefined &&
                !Equal.equals(startedBasis, refreshedBasis)
              ) {
                // Reply arrived before its matching config push: keep visible under startedBasis
                // until the matching push advances live config to refreshedBasis.
                recordBasisProvider = expectedOwnPushProvider;
                prePushProvider = startedState.provider;
              } else {
                recordBasisProvider = startedState.provider;
              }
            }
          }
          registry.update(fetchedWorkspaceSnapshotsAtom(environmentId), (current) =>
            recordFetchedWorkspaceSnapshot(
              current,
              { instanceId, cwd, fresh: input.fresh === true },
              result.providers,
              recordBasisProvider,
              prePushProvider,
              {
                pendingRevision,
                pendingCoverageRevision,
                pendingFloorRevision,
                pendingFloorCoverageRevision,
                pendingSession,
                pendingPriorSession,
              },
            ),
          );
        }),
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.instanceId ?? null,
            input.cwd ?? null,
            input.fresh ?? false,
            input.refreshModels ?? false,
            input.modelCatalogOnly ?? false,
            input.limitsOnly ?? false,
          ]),
      },
    }),
    updateProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:update-provider",
      tag: WS_METHODS.serverUpdateProvider,
    }),
    updateServer,
    stageServerUpdate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:stage-update",
      tag: WS_METHODS.serverUpdateServer,
    }),
    upsertKeybinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:upsert-keybinding",
      tag: WS_METHODS.serverUpsertKeybinding,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    removeKeybinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:remove-keybinding",
      tag: WS_METHODS.serverRemoveKeybinding,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    updateSettings,
    mutateProviderInstance: updateSettings,
    prepareAcpRegistryAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:prepare",
      tag: WS_METHODS.serverPrepareAcpRegistryAgent,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.agentId}`,
      },
    }),
    uninstallAcpRegistryManagedBinary: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:uninstall-managed-binary",
      tag: WS_METHODS.serverUninstallAcpRegistryManagedBinary,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.agentId}`,
      },
    }),
    acceptAcpRegistryUrlAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:accept-url-auth",
      tag: WS_METHODS.serverAcceptAcpRegistryUrlAuth,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.elicitationId}`,
      },
    }),
    listAcpRegistrySessions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-sessions",
      tag: WS_METHODS.serverListAcpRegistrySessions,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.cursor ?? "first"}`,
      },
    }),
    listAllAcpRegistrySessions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-all-sessions",
      tag: WS_METHODS.serverListAllAcpRegistrySessions,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.instanceId, input.cursor]),
      },
    }),
    importAcpRegistrySession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:import-session",
      tag: WS_METHODS.serverImportAcpRegistrySession,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.sessionId}`,
      },
    }),
    deleteAcpRegistrySession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:delete-session",
      tag: WS_METHODS.serverDeleteAcpRegistrySession,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.sessionId}`,
      },
    }),
    listAcpRegistryProviders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-providers",
      tag: WS_METHODS.serverListAcpRegistryProviders,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}`,
      },
    }),
    listAcpRegistryProjects: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-projects",
      tag: WS_METHODS.serverListAcpRegistryProjects,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.instanceId}`,
      },
    }),
    listAcpRegistryExtensions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-extensions",
      tag: WS_METHODS.serverListAcpRegistryExtensions,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}`,
      },
    }),
    setAcpRegistryExtensionSource: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:set-extension-source",
      tag: WS_METHODS.serverSetAcpRegistryExtensionSource,
    }),
    setAcpRegistryProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:set-provider",
      tag: WS_METHODS.serverSetAcpRegistryProvider,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.providerId}`,
      },
    }),
    disableAcpRegistryProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:disable-provider",
      tag: WS_METHODS.serverDisableAcpRegistryProvider,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.providerId}`,
      },
    }),
    logoutAcpRegistry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:logout",
      tag: WS_METHODS.serverLogoutAcpRegistry,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.instanceId}`,
      },
    }),
    ompLoginState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:omp-login:state",
      tag: WS_METHODS.ompLoginSubscribe,
      idleTtlMs: 0,
    }),
    listOmpLoginProviders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-login:list-providers",
      tag: WS_METHODS.ompLoginListProviders,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.instanceId}`,
      },
    }),
    startOmpLogin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-login:start",
      tag: WS_METHODS.ompLoginStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.instanceId}`,
      },
    }),
    respondOmpLogin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-login:respond",
      tag: WS_METHODS.ompLoginRespond,
    }),
    cancelOmpLogin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-login:cancel",
      tag: WS_METHODS.ompLoginCancel,
    }),
    signOutOmpLogin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-login:sign-out",
      tag: WS_METHODS.ompLoginSignOut,
    }),
    importOmpLoginCredentials: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-login:import-credentials",
      tag: WS_METHODS.ompLoginImportCredentials,
    }),
    ompMcpAuthState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:omp-mcp:auth-state",
      tag: WS_METHODS.ompMcpAuthSubscribe,
      idleTtlMs: 0,
    }),
    listOmpMcp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:list",
      tag: WS_METHODS.ompMcpList,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId ?? ""}`,
      },
    }),
    addOmpMcpServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:add-server",
      tag: WS_METHODS.ompMcpAddServer,
    }),
    removeOmpMcpServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:remove-server",
      tag: WS_METHODS.ompMcpRemoveServer,
    }),
    setOmpMcpServerEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:set-server-enabled",
      tag: WS_METHODS.ompMcpSetServerEnabled,
    }),
    testOmpMcpServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:test-server",
      tag: WS_METHODS.ompMcpTestServer,
    }),
    inspectOmpMcp: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:inspect",
      tag: WS_METHODS.ompMcpInspect,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId ?? ""}`,
      },
    }),
    startOmpMcpAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:auth-start",
      tag: WS_METHODS.ompMcpAuthStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.instanceId}`,
      },
    }),
    completeOmpMcpAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:auth-callback",
      tag: WS_METHODS.ompMcpAuthCallback,
    }),
    cancelOmpMcpAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:omp-mcp:auth-cancel",
      tag: WS_METHODS.ompMcpAuthCancel,
    }),
    signalProcess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:signal-process",
      tag: WS_METHODS.serverSignalProcess,
    }),
    upsertScheduledTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:upsert",
      tag: WS_METHODS.scheduledTasksUpsert,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    setScheduledTaskEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:set-enabled",
      tag: WS_METHODS.scheduledTasksSetEnabled,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    deleteScheduledTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:delete",
      tag: WS_METHODS.scheduledTasksDelete,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    // Deliberately not on the config lane: run-now blocks until the run is
    // dispatched, and a slow run must not stall settings/keybinding/provider
    // mutations (or other scheduled-task edits) queued behind it.
    runScheduledTaskNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:run-now",
      tag: WS_METHODS.scheduledTasksRunNow,
    }),
    rotateScheduledTaskWebhookToken: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:rotate-webhook-token",
      tag: WS_METHODS.scheduledTasksRotateWebhookToken,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    answerWorkflowQuestion: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:answer",
      tag: WS_METHODS.workflowsAnswer,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.runId, input.name]),
      },
    }),
    resumeWorkflowRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:resume",
      tag: WS_METHODS.workflowsResume,
      concurrency: workflowRunConcurrency,
    }),
    cancelWorkflowRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:cancel",
      tag: WS_METHODS.workflowsCancel,
      concurrency: workflowRunConcurrency,
    }),
    // Saves and deletes of one file go one after another: each carries its own text.
    saveWorkflowDefinition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:save-definition",
      tag: WS_METHODS.workflowsSaveDefinition,
      scheduler: workflowDefinitionScheduler,
      concurrency: workflowDefinitionConcurrency,
    }),
    deleteWorkflowDefinition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:workflows:delete-definition",
      tag: WS_METHODS.workflowsDeleteDefinition,
      scheduler: workflowDefinitionScheduler,
      concurrency: workflowDefinitionConcurrency,
    }),
    createGuestShare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:guest-share:create",
      tag: WS_METHODS.guestShareCreate,
    }),
    // Off the config lane: answering a card must not queue behind settings
    // edits. One answer per card at a time.
    answerSecretRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:secrets:answer-request",
      tag: WS_METHODS.secretsAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
    }),
    answerFeedbackRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:agent-feedback:answer-request",
      tag: WS_METHODS.agentFeedbackAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
    }),
    refreshUsageRates: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:refresh-usage-rates",
      tag: WS_METHODS.serverRefreshUsageRates,
      onStart: ({ environmentId }) => {
        forcedFreshUsageEnvironments.add(environmentId);
      },
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    checkOtlpEndpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:check-otlp-endpoint",
      tag: WS_METHODS.serverCheckOtlpEndpoint,
    }),
    checkSecretSource: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:check-secret-source",
      tag: WS_METHODS.serverCheckSecretSource,
    }),
    listTextGeneratorModels: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:list-text-generator-models",
      tag: WS_METHODS.serverListTextGeneratorModels,
    }),
    retryResourceTelemetry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:retry-resource-telemetry",
      tag: WS_METHODS.serverRetryResourceTelemetry,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
  };
}
