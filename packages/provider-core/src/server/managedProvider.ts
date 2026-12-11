import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as Tracer from "effect/Tracer";

import * as ProviderHost from "./ProviderHost.ts";
import {
  applyUsageLimitsUpdate,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "./usageLimits.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

// Keep auth identity and publication order private so snapshots can carry them without serializing them.
const providerBackendFingerprints = new WeakMap<ServerProvider, string | null>();
const providerAccountSwitchVersions = new WeakMap<ServerProvider, number>();
const providerSourceOrders = new WeakMap<
  ServerProvider,
  { readonly token: object; readonly sequence: number }
>();

export function tagProviderBackendFingerprint(
  snapshot: ServerProvider,
  fingerprint: string | null | undefined,
): ServerProvider {
  if (fingerprint !== undefined) {
    providerBackendFingerprints.set(snapshot, fingerprint);
  }
  return snapshot;
}

export function getProviderBackendFingerprint(
  snapshot: ServerProvider | undefined,
): string | null | undefined {
  return snapshot === undefined ? undefined : providerBackendFingerprints.get(snapshot);
}

export function tagProviderAccountSwitchVersion(
  snapshot: ServerProvider,
  version: number | undefined,
): ServerProvider {
  if (version !== undefined) {
    providerAccountSwitchVersions.set(snapshot, version);
  }
  return snapshot;
}

export function getProviderAccountSwitchVersion(
  snapshot: ServerProvider | undefined,
): number | undefined {
  return snapshot === undefined ? undefined : providerAccountSwitchVersions.get(snapshot);
}

export function tagProviderSourceOrder(
  snapshot: ServerProvider,
  order: { readonly token: object; readonly sequence: number } | undefined,
): ServerProvider {
  if (order !== undefined) {
    providerSourceOrders.set(snapshot, order);
  }
  return snapshot;
}

export function getProviderSourceOrder(
  snapshot: ServerProvider | undefined,
): { readonly token: object; readonly sequence: number } | undefined {
  return snapshot === undefined ? undefined : providerSourceOrders.get(snapshot);
}

export function preserveProviderSnapshotMeta<S extends ServerProvider>(
  source: ServerProvider,
  target: S,
): S {
  if (target === source) return target;
  tagProviderBackendFingerprint(target, getProviderBackendFingerprint(source));
  tagProviderAccountSwitchVersion(target, getProviderAccountSwitchVersion(source));
  tagProviderSourceOrder(target, getProviderSourceOrder(source));
  return target;
}

interface ProviderSnapshotState {
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
  readonly accountSwitchVersion: number;
  readonly sourceSequence: number;
  readonly backendFingerprint?: string | null | undefined;
  // null preserves an explicitly cleared plan across probes and enrichment.
  readonly usageAuthLabel: string | null | undefined;
  readonly checked: boolean;
  // False while an explicit refresh holds publication for its one-shot enrichment.
  readonly published: boolean;
}

function withUsageLimits(
  snapshot: ServerProvider,
  usageLimits: ServerProvider["usageLimits"],
): ServerProvider {
  if (snapshot.usageLimits === usageLimits) {
    return snapshot;
  }
  const { usageLimits: _previous, ...rest } = snapshot;
  return usageLimits ? { ...rest, usageLimits } : rest;
}

// A probe cannot know the latest version, so until enrichment looks it up again, keep the last
// answer for the same installed version. Otherwise known updates blink out on every recheck.
function keepKnownLatestVersion(previous: ServerProvider, probed: ServerProvider): ServerProvider {
  const known = previous.versionAdvisory;
  const currentVersion =
    probed.installedVersion !== undefined ? probed.installedVersion : probed.version;
  return probed.enabled &&
    probed.installed &&
    known?.latestVersion &&
    !probed.versionAdvisory?.latestVersion &&
    known.currentVersion === currentVersion
    ? { ...probed, versionAdvisory: known }
    : probed;
}

const FAILED_CHECK_RECHECK_DELAY = "30 seconds";
// Bounds `provider.refresh` so a stalled or long-lived enrichment cannot wedge callers indefinitely.
const ENRICHMENT_REFRESH_TIMEOUT = Duration.seconds(25);

/**
 * True inside a `checkProvider` whose failure over a ready provider is discarded for a recheck.
 * A provider that also records check results in its own state must leave that failure out of it.
 */
export const DeferringFailedCheck = Context.Reference<boolean>("t3/provider/DeferringFailedCheck", {
  defaultValue: () => false,
});

type UsageLimitsProbeResult =
  | ServerProvider["usageLimits"]
  | {
      readonly usageLimits: ServerProvider["usageLimits"];
      readonly auth?: {
        readonly status?: ServerProvider["auth"]["status"] | undefined;
        readonly type?: ServerProvider["auth"]["type"] | null | undefined;
        readonly endpoint?: string | null | undefined;
        readonly profileId?: string | null | undefined;
        readonly email?: string | null | undefined;
        readonly workspaceId?: string | null | undefined;
        readonly label?: string | null | undefined;
        readonly backendFingerprint?: string | null | undefined;
      };
      /** Runs only after this probe is accepted (not rejected by a concurrent account switch). */
      readonly onCommitted?: (committed: {
        readonly switchedAccount: boolean;
        readonly retainedPreviousUsageLimits: boolean;
      }) => Effect.Effect<void>;
    };

function unpackUsageLimitsProbe(result: UsageLimitsProbeResult) {
  if (result !== undefined && "usageLimits" in result) {
    return result;
  }
  return { usageLimits: result, auth: undefined, onCommitted: undefined };
}

export const makeManagedServerProvider = Effect.fn("makeManagedServerProvider")(function* <
  Settings,
>(input: {
  readonly resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
  readonly getSettings: Effect.Effect<Settings, ServerSettingsError>;
  readonly streamSettings: Stream.Stream<Settings>;
  readonly haveSettingsChanged: (previous: Settings, next: Settings) => boolean;
  readonly initialSnapshot: (settings: Settings) => Effect.Effect<ServerProvider>;
  readonly checkProvider: Effect.Effect<ServerProvider, ServerSettingsError>;
  /**
   * Optional publication guard evaluated immediately before committing `checkProvider`'s result.
   * Return false when a concurrent account invalidation superseded the probe while it was in flight.
   */
  readonly isCheckCommitAllowed?: Effect.Effect<boolean>;
  /** Runs only after `checkProvider`'s snapshot is actually committed to `snapshotStateRef`. */
  readonly onCheckCommitted?: (committed: {
    readonly snapshot: ServerProvider;
    readonly switchedAccount: boolean;
    readonly retainedPreviousUsageLimits: boolean;
  }) => Effect.Effect<void>;
  readonly checkUsageLimits?: Effect.Effect<UsageLimitsProbeResult>;
  /** While usage reads probeFailed, the interval reruns only `checkUsageLimits`, not the full check. */
  readonly recoverUsageOnInterval?: boolean;
  readonly invalidateUsageCache?: Effect.Effect<void>;
  readonly enrichSnapshot?: (input: {
    readonly settings: Settings;
    readonly snapshot: ServerProvider;
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
    /**
     * Releases explicit `refresh` callers waiting for this enrichment pass without exiting the
     * fiber. Use when `enrichSnapshot` also keeps a long-lived stream open after initial work.
     */
    readonly signalEnriched: Effect.Effect<void>;
  }) => Effect.Effect<void>;
  /**
   * Set true when `enrichSnapshot` performs bounded one-shot work (such as version-advisory
   * lookup) that explicit `refresh` callers should wait for before publishing.
   */
  readonly awaitEnrichmentOnRefresh?: boolean;
  readonly refreshInterval?: Duration.Input;
  readonly refreshOnInterval?: boolean | ((snapshot: ServerProvider) => boolean);
  readonly checkProviderOnSettingsChange?: (previous: Settings, next: Settings) => boolean;
  /** A published check this accepts is retried after 30 seconds instead of the full interval. */
  readonly retryCheckSoon?: (snapshot: ServerProvider) => boolean;
}): Effect.fn.Return<
  ManagedServerProvider,
  ServerSettingsError,
  Scope.Scope | ProviderHost.ProviderHost
> {
  const host = yield* ProviderHost.ProviderHost;
  const refreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshQueued = yield* Ref.make<symbol | null>(null);
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerProvider>(),
    PubSub.shutdown,
  );
  const sourceToken = {};
  const initialSettings = yield* input.getSettings;
  const initialSnapshot = yield* input.initialSnapshot(initialSettings);
  tagProviderAccountSwitchVersion(initialSnapshot, 0);
  tagProviderSourceOrder(initialSnapshot, { token: sourceToken, sequence: 0 });
  const snapshotStateRef = yield* Ref.make<ProviderSnapshotState>({
    snapshot: initialSnapshot,
    enrichmentGeneration: 0,
    accountSwitchVersion: 0,
    sourceSequence: 0,
    backendFingerprint: getProviderBackendFingerprint(initialSnapshot),
    usageAuthLabel: undefined,
    checked: false,
    published: true,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const recheckPendingRef = yield* Ref.make(false);
  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  const enrichmentFiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
  const enrichmentBarrierRef = yield* Ref.make<{
    readonly generation: number;
    readonly done: Deferred.Deferred<void>;
  } | null>(null);
  const scope = yield* Effect.scope;
  const awaitEnrichmentOnRefresh =
    input.enrichSnapshot !== undefined && input.awaitEnrichmentOnRefresh === true;

  const publishPendingSnapshot = (generation: number) =>
    Ref.modify(snapshotStateRef, (state) =>
      state.enrichmentGeneration === generation && !state.published
        ? ([state.snapshot, { ...state, published: true }] as const)
        : ([null, state] as const),
    ).pipe(
      Effect.flatMap((snapshot) =>
        snapshot === null ? Effect.void : PubSub.publish(changesPubSub, snapshot),
      ),
    );

  const publishEnrichedSnapshot = Effect.fn("publishEnrichedSnapshot")(function* (
    generation: number,
    nextSnapshot: ServerProvider,
  ) {
    const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
      if (state.enrichmentGeneration !== generation) {
        return [null, state] as const;
      }
      // Enrichment must not revert usage updates newer than its input snapshot.
      const merged = withUsageLimits(
        state.usageAuthLabel === undefined
          ? nextSnapshot
          : {
              ...nextSnapshot,
              auth: { ...nextSnapshot.auth, label: state.usageAuthLabel ?? undefined },
            },
        state.snapshot.usageLimits,
      );
      if (state.published && Equal.equals(state.snapshot, merged)) {
        return [null, state] as const;
      }
      const nextSequence = state.sourceSequence + 1;
      // R50 + R51: Preserve private backend fingerprint, account switch version, and monotonic
      // per-source publication order across enrichment clones.
      tagProviderBackendFingerprint(merged, state.backendFingerprint);
      tagProviderAccountSwitchVersion(merged, state.accountSwitchVersion);
      tagProviderSourceOrder(merged, { token: sourceToken, sequence: nextSequence });
      return [
        merged,
        { ...state, snapshot: merged, sourceSequence: nextSequence, published: true },
      ] as const;
    });
    if (snapshotToPublish === null) {
      return;
    }
    yield* PubSub.publish(changesPubSub, snapshotToPublish);
  });

  const restartSnapshotEnrichment = Effect.fn("restartSnapshotEnrichment")(function* (
    settings: Settings,
    snapshot: ServerProvider,
    generation: number,
  ) {
    const barrier =
      input.enrichSnapshot && snapshot.enabled
        ? { generation, done: yield* Deferred.make<void>() }
        : null;
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Publish the replacement barrier before interrupting the previous fiber so callers waiting
        // on the old barrier observe the new one instead of a transient null gap. Complete the
        // replaced barrier ourselves too in case the previous fiber is interrupted before its
        // `onExit` handler ever runs.
        const previousBarrier = yield* Ref.getAndSet(enrichmentBarrierRef, barrier);
        const releasePrevious =
          previousBarrier === null
            ? Effect.void
            : Deferred.succeed(previousBarrier.done, undefined).pipe(Effect.asVoid);
        const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
        if (previousFiber) {
          yield* restore(Fiber.interrupt(previousFiber).pipe(Effect.ignore)).pipe(
            Effect.ensuring(releasePrevious),
          );
        } else {
          yield* releasePrevious;
        }

        if (!input.enrichSnapshot || !snapshot.enabled || barrier === null) {
          return;
        }

        const signalEnriched = publishPendingSnapshot(generation).pipe(
          Effect.ensuring(Deferred.succeed(barrier.done, undefined)),
          Effect.asVoid,
        );

        const fiber = yield* Effect.interruptible(
          input.enrichSnapshot({
            settings,
            snapshot,
            getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
            publishSnapshot: (nextSnapshot) => publishEnrichedSnapshot(generation, nextSnapshot),
            signalEnriched,
          }),
        ).pipe(
          Effect.onExit((exit) =>
            (Exit.hasInterrupts(exit) ? Effect.void : publishPendingSnapshot(generation)).pipe(
              Effect.ensuring(Deferred.succeed(barrier.done, undefined)),
            ),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope),
        );

        yield* Ref.set(enrichmentFiberRef, fiber);
      }).pipe(
        Effect.onInterrupt(() =>
          publishPendingSnapshot(generation).pipe(
            Effect.ensuring(
              barrier === null
                ? Effect.void
                : Ref.update(enrichmentBarrierRef, (current) =>
                    current === barrier ? null : current,
                  ).pipe(Effect.andThen(Deferred.succeed(barrier.done, undefined)), Effect.asVoid),
            ),
          ),
        ),
      ),
    );
  });

  const applySnapshotBase = Effect.fn("applySnapshot")(function* (
    nextSettings: Settings,
    options?: {
      readonly forceRefresh?: boolean;
      readonly deferFailure?: boolean;
      readonly deferPublish?: boolean;
    },
  ) {
    const previousSettings = yield* Ref.get(settingsRef);
    const settingsChanged =
      options?.forceRefresh === true || input.haveSettingsChanged(previousSettings, nextSettings);
    // Nothing watches credential files, so any settings apply rechecks a failed sign-in.
    const { snapshot: currentSnapshot } = yield* Ref.get(snapshotStateRef);
    const forceRefresh =
      options?.forceRefresh === true ||
      (currentSnapshot.enabled && currentSnapshot.auth.status === "unauthenticated");
    if (!forceRefresh && !settingsChanged) {
      yield* Ref.set(settingsRef, nextSettings);
      return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
    }

    if (
      !forceRefresh &&
      input.checkProviderOnSettingsChange?.(previousSettings, nextSettings) === false
    ) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { snapshot, generation } = yield* Ref.modify(snapshotStateRef, (state) => {
            const nextGeneration = state.enrichmentGeneration + 1;
            return [
              { snapshot: state.snapshot, generation: nextGeneration },
              { ...state, enrichmentGeneration: nextGeneration },
            ] as const;
          });
          yield* Ref.set(settingsRef, nextSettings);
          yield* restore(restartSnapshotEnrichment(nextSettings, snapshot, generation)).pipe(
            Effect.onInterrupt(() => publishPendingSnapshot(generation)),
          );
          return snapshot;
        }),
      );
    }

    // A probe without usage must not erase a report published while its I/O was in flight.
    const stateBeforeProbe = yield* Ref.get(snapshotStateRef);
    const usageBeforeProbe = stateBeforeProbe.snapshot.usageLimits;
    const probedSnapshot = yield* input.checkProvider.pipe(
      Effect.provideService(DeferringFailedCheck, options?.deferFailure === true),
    );
    // One failed periodic check over a ready provider is often transient; recheck before showing it.
    if (
      options?.deferFailure === true &&
      probedSnapshot.status === "error" &&
      probedSnapshot.auth.status !== "unauthenticated"
    ) {
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      if (snapshot.enabled && snapshot.status === "ready") {
        yield* Ref.set(recheckPendingRef, true);
        return snapshot;
      }
    }
    const deferPublish =
      options?.deferPublish === true &&
      input.enrichSnapshot !== undefined &&
      probedSnapshot.enabled;
    const nextSnapshot = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const commitAllowed = input.isCheckCommitAllowed ? yield* input.isCheckCommitAllowed : true;
        if (!commitAllowed) {
          if ((yield* Ref.getAndSet(recheckPendingRef, true)) !== true) {
            yield* Queue.offer(refreshIntervalChanges, undefined);
          }
          return (yield* Ref.get(snapshotStateRef)).snapshot;
        }
        const { committed, snapshot, generation, switchedAccount, retainedPreviousUsageLimits } =
          yield* Ref.modify(snapshotStateRef, (state) => {
            if (state.accountSwitchVersion !== stateBeforeProbe.accountSwitchVersion) {
              return [
                {
                  committed: false as boolean,
                  snapshot: state.snapshot,
                  generation: state.enrichmentGeneration,
                  switchedAccount: false as boolean,
                  retainedPreviousUsageLimits: false as boolean,
                },
                state,
              ] as const;
            }
            const nextGeneration = input.enrichSnapshot
              ? state.enrichmentGeneration + 1
              : state.enrichmentGeneration;
            // Failed reads retain limits only for the same account, backend, and original workspace.
            const previous = state.snapshot.auth;
            const nextBackendFingerprint = getProviderBackendFingerprint(probedSnapshot);
            const backendFingerprintChanged =
              nextBackendFingerprint !== undefined &&
              state.backendFingerprint !== undefined &&
              nextBackendFingerprint !== state.backendFingerprint;
            const switchedAccount =
              backendFingerprintChanged ||
              probedSnapshot.auth.status !== previous.status ||
              probedSnapshot.auth.type !== previous.type ||
              probedSnapshot.auth.endpoint !== previous.endpoint ||
              probedSnapshot.auth.profileId !== previous.profileId ||
              (previous.email !== undefined &&
                probedSnapshot.auth.email?.toLowerCase() !== previous.email.toLowerCase()) ||
              (previous.workspaceId !== undefined &&
                probedSnapshot.auth.workspaceId !== previous.workspaceId) ||
              (probedSnapshot.auth.workspaceId !== undefined &&
                probedSnapshot.auth.workspaceId !== previous.workspaceId);
            const usageLimits = switchedAccount
              ? probedSnapshot.usageLimits
              : probedSnapshot.usageLimits === undefined &&
                  state.snapshot.usageLimits !== usageBeforeProbe
                ? state.snapshot.usageLimits
                : resolveUsageLimitsAfterProbe({
                    published: state.snapshot.usageLimits,
                    probed: probedSnapshot.usageLimits,
                  });
            const retainedPreviousUsageLimits =
              !switchedAccount &&
              state.snapshot.usageLimits !== undefined &&
              usageLimits !== probedSnapshot.usageLimits;
            const workspaceId =
              usageLimits === probedSnapshot.usageLimits
                ? undefined
                : state.snapshot.auth.workspaceId;
            const usageAuthLabel =
              !switchedAccount && usageLimits?.checkedAt === state.snapshot.usageLimits?.checkedAt
                ? state.usageAuthLabel
                : undefined;
            const labeledProbe =
              usageAuthLabel === undefined
                ? probedSnapshot
                : {
                    ...probedSnapshot,
                    auth: { ...probedSnapshot.auth, label: usageAuthLabel ?? undefined },
                  };
            const usageSnapshot = withUsageLimits(
              workspaceId && !probedSnapshot.auth.workspaceId
                ? { ...labeledProbe, auth: { ...labeledProbe.auth, workspaceId } }
                : labeledProbe,
              usageLimits,
            );
            const next = input.enrichSnapshot
              ? keepKnownLatestVersion(state.snapshot, usageSnapshot)
              : usageSnapshot;
            const effectiveBackendFingerprint =
              nextBackendFingerprint !== undefined
                ? nextBackendFingerprint
                : state.backendFingerprint;
            const nextAccountSwitchVersion = state.accountSwitchVersion + (switchedAccount ? 1 : 0);
            const nextSequence = state.sourceSequence + 1;
            tagProviderBackendFingerprint(next, effectiveBackendFingerprint);
            tagProviderAccountSwitchVersion(next, nextAccountSwitchVersion);
            tagProviderSourceOrder(next, { token: sourceToken, sequence: nextSequence });
            return [
              {
                committed: true,
                snapshot: next,
                generation: nextGeneration,
                switchedAccount,
                retainedPreviousUsageLimits,
              },
              {
                snapshot: next,
                enrichmentGeneration: nextGeneration,
                accountSwitchVersion: nextAccountSwitchVersion,
                sourceSequence: nextSequence,
                backendFingerprint: effectiveBackendFingerprint,
                usageAuthLabel,
                checked: true,
                published: !deferPublish,
              },
            ] as const;
          });
        if (!committed) {
          if ((yield* Ref.getAndSet(recheckPendingRef, true)) !== true) {
            yield* Queue.offer(refreshIntervalChanges, undefined);
          }
          return snapshot;
        }
        if (input.onCheckCommitted !== undefined) {
          yield* input.onCheckCommitted({
            snapshot,
            switchedAccount,
            retainedPreviousUsageLimits,
          });
        }
        yield* Ref.set(settingsRef, nextSettings);
        if (input.retryCheckSoon !== undefined) {
          const retry = input.retryCheckSoon(snapshot);
          // Wake the interval loop so its next sleep matches this check, wherever the check ran.
          if ((yield* Ref.getAndSet(recheckPendingRef, retry)) !== retry) {
            yield* Queue.offer(refreshIntervalChanges, undefined);
          }
        }
        if (!deferPublish) {
          yield* PubSub.publish(changesPubSub, snapshot);
        }
        yield* restore(restartSnapshotEnrichment(nextSettings, snapshot, generation)).pipe(
          Effect.onInterrupt(() => publishPendingSnapshot(generation)),
        );
        return snapshot;
      }),
    );
    return nextSnapshot;
  });
  const applySnapshot = (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean; readonly deferPublish?: boolean },
  ) => refreshSemaphore.withPermits(1)(applySnapshotBase(nextSettings, options));

  // Providers call this on every token-usage tick, usually without changing the snapshot.
  const applyUsageLimits: ManagedServerProvider["applyUsageLimits"] = Effect.fnUntraced(
    function* (update) {
      const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
        // R50 + R51: Fence live rate-limit updates against the query's launch accountSwitchVersion
        // and backendFingerprint; never treat an unknown host backendFingerprint as a match.
        if (
          (update.expectedAccountSwitchVersion !== undefined &&
            state.accountSwitchVersion !== update.expectedAccountSwitchVersion) ||
          (update.expectedBackendFingerprint !== undefined &&
            (state.backendFingerprint === undefined ||
              state.backendFingerprint !== update.expectedBackendFingerprint))
        ) {
          return [null, state] as const;
        }
        const complete = update.complete && update.windows.length > 0;
        const usageLimits = complete
          ? makeUsageLimits(update)
          : applyUsageLimitsUpdate({
              previous: state.snapshot.usageLimits,
              update,
              checkedAt: update.checkedAt,
            });
        const { auth } = state.snapshot;
        const label = update.windows.length > 0 ? update.authLabel : undefined;
        const relabel =
          (label !== undefined || (complete && state.usageAuthLabel !== undefined)) &&
          label !== auth.label;
        if (usageLimits === state.snapshot.usageLimits && !relabel) {
          return [null, state] as const;
        }
        const snapshot = withUsageLimits(
          relabel ? { ...state.snapshot, auth: { ...auth, label } } : state.snapshot,
          usageLimits,
        );
        const nextSequence = state.sourceSequence + 1;
        // R50 + R51: Preserve private backend fingerprint, account switch version, and source order.
        tagProviderBackendFingerprint(snapshot, state.backendFingerprint);
        tagProviderAccountSwitchVersion(snapshot, state.accountSwitchVersion);
        tagProviderSourceOrder(snapshot, { token: sourceToken, sequence: nextSequence });
        return [
          state.published ? snapshot : null,
          {
            ...state,
            snapshot,
            sourceSequence: nextSequence,
            usageAuthLabel: label ?? (complete ? null : state.usageAuthLabel),
          },
        ] as const;
      });
      if (snapshotToPublish !== null) {
        yield* PubSub.publish(changesPubSub, snapshotToPublish);
      }
    },
  );

  const awaitEnrichment = Effect.fn("ManagedServerProvider.awaitEnrichment")(function* () {
    while (true) {
      const barrier = yield* Ref.get(enrichmentBarrierRef);
      if (barrier === null) return;
      const completed = yield* Deferred.await(barrier.done).pipe(
        Effect.timeoutOption(ENRICHMENT_REFRESH_TIMEOUT),
      );
      const current = yield* Ref.get(enrichmentBarrierRef);
      if (Option.isNone(completed)) {
        // Only publish if this exact generation is still active; if a newer refresh already
        // replaced it, wait on the replacement with its own deadline instead of flushing its probe.
        if (current !== barrier) continue;
        yield* publishPendingSnapshot(barrier.generation);
        return;
      }
      if (current === barrier) return;
    }
  });

  const refreshSnapshot = Effect.fn("refreshSnapshot")(function* () {
    const nextSettings = yield* input.getSettings;
    const probed = yield* applySnapshot(nextSettings, {
      forceRefresh: true,
      deferPublish: awaitEnrichmentOnRefresh,
    });
    if (!awaitEnrichmentOnRefresh) {
      return probed;
    }
    yield* awaitEnrichment();
    return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
  });

  const canRefreshUsage = (snapshot: ServerProvider) => {
    if (!snapshot.enabled) return false;
    if (input.checkUsageLimits !== undefined) {
      return snapshot.installed && snapshot.auth.status !== "unauthenticated";
    }
    return (
      snapshot.usageLimits !== undefined &&
      snapshot.usageLimits.unavailable?.reason !== "unsupported"
    );
  };

  const applyUsageLimitsProbe = Effect.fn("ManagedServerProvider.applyUsageLimitsProbe")(function* (
    checkUsageLimits: Effect.Effect<UsageLimitsProbeResult>,
  ) {
    const {
      snapshot: before,
      accountSwitchVersion: versionBeforeProbe,
      backendFingerprint: fingerprintBeforeProbe,
    } = yield* Ref.get(snapshotStateRef);
    if (!canRefreshUsage(before)) return;
    const {
      usageLimits: probed,
      auth: probedAuth,
      onCommitted,
    } = unpackUsageLimitsProbe(yield* checkUsageLimits);
    if (probed === undefined) return;
    // R54: Commit the updated fence, run `onCommitted`, and publish atomically without interruption
    // so cancelling a refresh cannot leave stale scoped limit names under a newly committed fence.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const outcome = yield* Ref.modify(snapshotStateRef, (state) => {
          if (!state.snapshot.enabled || state.snapshot.auth.status === "unauthenticated") {
            return [
              {
                accepted: false as boolean,
                snapshot: null as ServerProvider | null,
                switchedAccount: false as boolean,
                retainedPreviousUsageLimits: false as boolean,
              },
              state,
            ] as const;
          }
          const differs = (a: string | undefined, b: string | undefined) =>
            a !== undefined && b !== undefined && a !== b;
          const optionalFieldSwitched = (
            probedVal: string | null | undefined,
            currentVal: string | undefined,
          ) =>
            probedVal !== undefined &&
            (probedVal === null ? currentVal !== undefined : probedVal !== currentVal);
          // R46 + R47 + R48 + R49: Reject late usage probes whenever accountSwitchVersion advanced
          // (catching A -> B -> A round-trips), backendFingerprint changed (catching same-origin path
          // switches), or auth status/type/endpoint/profile/email/workspace identity changed.
          const concurrentSwitch =
            state.accountSwitchVersion !== versionBeforeProbe ||
            state.backendFingerprint !== fingerprintBeforeProbe ||
            state.snapshot.auth.status !== before.auth.status ||
            state.snapshot.auth.type !== before.auth.type ||
            state.snapshot.auth.endpoint !== before.auth.endpoint ||
            state.snapshot.auth.profileId !== before.auth.profileId ||
            (state.snapshot.auth.email?.toLowerCase() ?? undefined) !==
              (before.auth.email?.toLowerCase() ?? undefined) ||
            state.snapshot.auth.workspaceId !== before.auth.workspaceId;
          if (concurrentSwitch) {
            return [
              {
                accepted: false,
                snapshot: null,
                switchedAccount: false,
                retainedPreviousUsageLimits: false,
              },
              state,
            ] as const;
          }
          const probedBackendFingerprint = probedAuth?.backendFingerprint;
          const probedFingerprintSwitched =
            probedBackendFingerprint !== undefined &&
            state.backendFingerprint !== undefined &&
            probedBackendFingerprint !== state.backendFingerprint;
          const probedSwitched =
            probedFingerprintSwitched ||
            (probedAuth !== undefined &&
              ((probedAuth.status !== undefined &&
                probedAuth.status !== state.snapshot.auth.status) ||
                optionalFieldSwitched(probedAuth.type, state.snapshot.auth.type) ||
                optionalFieldSwitched(probedAuth.endpoint, state.snapshot.auth.endpoint) ||
                optionalFieldSwitched(probedAuth.profileId, state.snapshot.auth.profileId) ||
                (probedAuth.email === null
                  ? state.snapshot.auth.email !== undefined
                  : differs(
                      probedAuth.email?.toLowerCase(),
                      state.snapshot.auth.email?.toLowerCase(),
                    )) ||
                (probedAuth.workspaceId === null
                  ? state.snapshot.auth.workspaceId !== undefined
                  : differs(probedAuth.workspaceId, state.snapshot.auth.workspaceId))));
          const usageLimits = probedSwitched
            ? probed
            : resolveUsageLimitsAfterProbe({
                published: state.snapshot.usageLimits,
                probed,
              });
          const retainedPreviousUsageLimits =
            !probedSwitched && state.snapshot.usageLimits !== undefined && usageLimits !== probed;
          const baseAuth = state.snapshot.auth;
          let nextAuth = baseAuth;
          if (probedSwitched && probedAuth) {
            const {
              type: _t,
              endpoint: _ep,
              profileId: _p,
              email: _e,
              workspaceId: _w,
              label: _l,
              ...restAuth
            } = baseAuth;
            const resolvedType =
              probedAuth.type === undefined ? baseAuth.type : (probedAuth.type ?? undefined);
            const resolvedEndpoint =
              probedAuth.endpoint === undefined
                ? baseAuth.endpoint
                : (probedAuth.endpoint ?? undefined);
            const resolvedProfileId =
              probedAuth.profileId === undefined
                ? baseAuth.profileId
                : (probedAuth.profileId ?? undefined);
            nextAuth = {
              ...restAuth,
              ...(probedAuth.status !== undefined ? { status: probedAuth.status } : {}),
              ...(resolvedType !== undefined ? { type: resolvedType } : {}),
              ...(resolvedEndpoint !== undefined ? { endpoint: resolvedEndpoint } : {}),
              ...(resolvedProfileId !== undefined ? { profileId: resolvedProfileId } : {}),
              ...(probedAuth.email ? { email: probedAuth.email } : {}),
              ...(probedAuth.workspaceId ? { workspaceId: probedAuth.workspaceId } : {}),
              ...(probedAuth.label ? { label: probedAuth.label } : {}),
            };
          } else if (probedAuth) {
            const email = baseAuth.email ?? probedAuth.email ?? undefined;
            const workspaceId = baseAuth.workspaceId ?? probedAuth.workspaceId ?? undefined;
            const label = probedAuth.label ?? undefined ?? baseAuth.label;
            if (
              email !== baseAuth.email ||
              workspaceId !== baseAuth.workspaceId ||
              label !== baseAuth.label
            ) {
              nextAuth = {
                ...baseAuth,
                ...(email ? { email } : {}),
                ...(workspaceId ? { workspaceId } : {}),
                ...(label ? { label } : {}),
              };
            }
          }
          const nextBackendFingerprint =
            probedBackendFingerprint !== undefined
              ? probedBackendFingerprint
              : state.backendFingerprint;
          const snapshot = withUsageLimits(
            nextAuth === baseAuth ? state.snapshot : { ...state.snapshot, auth: nextAuth },
            usageLimits,
          );
          tagProviderBackendFingerprint(snapshot, nextBackendFingerprint);
          const usageAuthLabel = probedSwitched
            ? undefined
            : (probedAuth?.label ?? undefined ?? state.usageAuthLabel);
          if (
            Equal.equals(state.snapshot, snapshot) &&
            usageAuthLabel === state.usageAuthLabel &&
            nextBackendFingerprint === state.backendFingerprint
          ) {
            return [
              {
                accepted: true,
                snapshot: null,
                switchedAccount: probedSwitched,
                retainedPreviousUsageLimits,
              },
              state,
            ] as const;
          }
          // Enrichment still running for the previous account must not republish its auth.
          const enrichmentGeneration = state.enrichmentGeneration + (probedSwitched ? 1 : 0);
          const accountSwitchVersion = state.accountSwitchVersion + (probedSwitched ? 1 : 0);
          const nextSequence = state.sourceSequence + 1;
          tagProviderAccountSwitchVersion(snapshot, accountSwitchVersion);
          tagProviderSourceOrder(snapshot, { token: sourceToken, sequence: nextSequence });
          const published = state.published || probedSwitched;
          return [
            {
              accepted: true,
              snapshot: published ? snapshot : null,
              switchedAccount: probedSwitched,
              retainedPreviousUsageLimits,
            },
            {
              ...state,
              snapshot,
              backendFingerprint: nextBackendFingerprint,
              usageAuthLabel,
              enrichmentGeneration,
              accountSwitchVersion,
              sourceSequence: nextSequence,
              published,
            },
          ] as const;
        });
        if (outcome.accepted && onCommitted !== undefined) {
          yield* onCommitted({
            switchedAccount: outcome.switchedAccount,
            retainedPreviousUsageLimits: outcome.retainedPreviousUsageLimits,
          });
        }
        if (outcome.snapshot !== null) {
          yield* PubSub.publish(changesPubSub, outcome.snapshot);
        }
      }),
    );
  });

  const refreshUsage = Effect.fn("ManagedServerProvider.refreshUsage")(function* () {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!canRefreshUsage(snapshot)) return;
    // An in-flight refresh may have read cached usage, so one refresh waits behind it.
    const claim = Symbol();
    const release = Ref.update(usageRefreshQueued, (queued) => (queued === claim ? null : queued));
    const checkUsageLimits = input.checkUsageLimits;
    yield* Effect.uninterruptibleMask((restore) =>
      Ref.modify(usageRefreshQueued, (queued) => [queued !== null, queued ?? claim]).pipe(
        Effect.flatMap((held) =>
          held
            ? Effect.void
            : restore(
                checkUsageLimits
                  ? usageRefreshSemaphore.withPermits(1)(
                      release.pipe(Effect.andThen(applyUsageLimitsProbe(checkUsageLimits))),
                    )
                  : refreshSemaphore.withPermits(1)(
                      release.pipe(
                        Effect.andThen(input.invalidateUsageCache ?? Effect.void),
                        Effect.andThen(input.getSettings),
                        Effect.flatMap((settings) =>
                          applySnapshotBase(settings, { forceRefresh: true }),
                        ),
                      ),
                    ),
              ).pipe(Effect.onInterrupt(() => release)),
        ),
      ),
    );
  });

  const needsUsageRecovery = (snapshot: ServerProvider) =>
    input.recoverUsageOnInterval === true &&
    snapshot.installed &&
    snapshot.status === "ready" &&
    snapshot.auth.status === "authenticated" &&
    snapshot.usageLimits?.unavailable?.reason === "probeFailed";

  const needsProviderRefresh = (snapshot: ServerProvider) =>
    input.refreshOnInterval !== false &&
    (typeof input.refreshOnInterval !== "function" || input.refreshOnInterval(snapshot));

  const refreshOnInterval = Effect.fn("ManagedServerProvider.refreshOnInterval")(function* (
    deferFailure: boolean,
  ) {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!snapshot.enabled) return;
    if (!needsUsageRecovery(snapshot) || !input.checkUsageLimits) {
      if (needsProviderRefresh(snapshot)) {
        yield* applySnapshotBase(yield* input.getSettings, { forceRefresh: true, deferFailure });
      }
      return;
    }
    yield* applyUsageLimitsProbe(input.checkUsageLimits);
  });

  const shouldRefreshOnInterval = Effect.gen(function* () {
    const state = yield* Ref.get(snapshotStateRef);
    // A disabled instance has nothing to probe; a periodic check would only
    // republish a snapshot that differs in checkedAt.
    if (
      !state.snapshot.enabled ||
      (!needsUsageRecovery(state.snapshot) && !needsProviderRefresh(state.snapshot))
    ) {
      return false;
    }
    const instanceId = state.snapshot.instanceId;
    const [genericDemand, instanceDemand] = yield* Effect.all([
      host.shouldRunBackgroundWork({ type: "provider-status" }),
      host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
    ]);
    return genericDemand || instanceDemand;
  });

  const getRefreshInterval =
    input.refreshInterval !== undefined
      ? Effect.succeed(input.refreshInterval)
      : host.settings.get.pipe(
          Effect.map(
            (settings) =>
              resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
          ),
          Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
        );

  if (input.refreshInterval === undefined) {
    const serverSettingsChanges = yield* host.settings.subscribe;
    yield* serverSettingsChanges.pipe(
      Stream.map((settings) =>
        Duration.toMillis(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ),
      ),
      Stream.changes,
      Stream.runForEach(() => Queue.offer(refreshIntervalChanges, undefined).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
  }

  // A failed check must not end this subscription: the next settings change
  // retries, like the periodic and initial checks below.
  yield* Stream.runForEach(input.streamSettings, (nextSettings) =>
    Effect.asVoid(applySnapshot(nextSettings)).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.forkScoped);

  yield* Effect.forever(
    Effect.all([getRefreshInterval, Ref.get(recheckPendingRef)]).pipe(
      Effect.flatMap(([configuredInterval, recheckPending]) => {
        const refreshInterval =
          recheckPending && Duration.toMillis(Duration.fromInputUnsafe(configuredInterval)) > 0
            ? FAILED_CHECK_RECHECK_DELAY
            : configuredInterval;
        // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - races the interval against a settings-change signal, not a timeout
        return Effect.raceFirst(
          Effect.sleep(
            Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) <= 0
              ? "60 seconds"
              : refreshInterval,
          ).pipe(Effect.as(true)),
          Queue.take(refreshIntervalChanges).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((intervalElapsed) =>
            intervalElapsed && Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) > 0
              ? shouldRefreshOnInterval.pipe(
                  Effect.flatMap((shouldRefresh) =>
                    shouldRefresh
                      ? Ref.set(recheckPendingRef, false).pipe(
                          Effect.andThen(
                            refreshSemaphore.withPermits(1)(refreshOnInterval(!recheckPending)),
                          ),
                        )
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        );
      }),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(
    // Runs for the provider's lifetime; under this span every check would join one endless trace.
    Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
    Effect.forkScoped,
  );

  // Probes spawn provider CLIs; starting them during server startup slows the first client load.
  yield* (host.awaitServerReady ?? Effect.void).pipe(
    Effect.andThen(
      // Read under the lock, so a settings check in flight cannot be overwritten with older settings.
      refreshSemaphore.withPermits(1)(
        Ref.get(settingsRef).pipe(
          Effect.flatMap((settings) => applySnapshotBase(settings, { forceRefresh: true })),
        ),
      ),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return {
    resolveMaintenance: input.resolveMaintenance,
    getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
    currentAccountFence: Ref.get(snapshotStateRef).pipe(
      Effect.map((state) => ({
        accountSwitchVersion: state.accountSwitchVersion,
        backendFingerprint: state.backendFingerprint,
      })),
    ),
    isAwaitingFirstCheck: Ref.get(snapshotStateRef).pipe(Effect.map((state) => !state.checked)),
    refresh: input
      .resolveMaintenance({ fresh: true })
      .pipe(Effect.andThen(refreshSnapshot), Effect.tapError(Effect.logError), Effect.orDie),
    applyUsageLimits,
    refreshUsage: refreshUsage(),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies ManagedServerProvider;
});
