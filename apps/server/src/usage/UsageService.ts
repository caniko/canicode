import {
  defaultInstanceIdForDriver,
  providerInstanceConfigEnabledFlag,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type UsageAccessRequest,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  hasWorktreeConfigExtension,
  isBareGitConfig,
  parseCoreWorktreeFromGitConfig,
} from "@t3tools/shared/git";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { composeWorkspaceConsumerEnv } from "@t3tools/provider-core/server/workspaceEnvironment";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import { bundledModelRates } from "./bundledModelRates.ts";
import {
  canonicalModelFilter,
  makeUsageDayFormatter,
  preAggregateFileRecords,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
  type PreAggregatedFileRollup,
} from "./usageAggregation.ts";
import { createOverrideRateTable, parseRateTable, type RateTable } from "./usagePricing.ts";
import { piLaunchSessionDir } from "@t3tools/provider-pi/server/usage";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  parseGitfileTarget,
  resolveGitDirectoryPointer,
  resolveGitFilePointer,
  stripGitMetadataTrailingNewlines,
} from "../project/worktreeContainer.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ChildProcessSpawner } from "effect/process";
import {
  anchorResolvedExecutablePath,
  readBoundedRegularFileDetailed,
  resolveCommandPath,
  resolvePhysicalDirectoryPath,
} from "@t3tools/shared/shell";
import {
  anchorClaudeHomeInEnvironment,
  anchorClaudeHomePath,
  claudeEnvValue,
  claudeUnwoundHomeDirectory,
  hasCwdDependentClaudeConfigDir,
  isCwdDependentClaudePath,
  resolveClaudeProfileDir,
} from "../provider/Drivers/ClaudeHome.ts";
import {
  DESKTOP_HOST_SCOPE_ENV,
  hashCacheDiscriminator,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  SCAN_CACHE_FILE_NAME,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

// Only unwind host DIRENV_DIFF for drivers whose launchers also unwind host direnv, so usage roots
// stay aligned with each launcher's profile resolution.
const UNWOUND_HOST_USAGE_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "pi",
  "ohmypi",
  "antigravity",
]);

const TRANSCRIPT_READ_CONCURRENCY = 4;
const TRANSCRIPT_DIR_CONCURRENCY = 4;
const PERSIST_DEBOUNCE_MS = 2_000;
const SUMMARY_CACHE_CAPACITY = 16;
const PERSISTED_SUMMARY_LIMIT = 6;
const SUMMARY_DISK_CACHE_FILE_NAME = "usage-summary-cache-v1.json";
const FILE_ROLLUP_CONTEXT_LIMIT = 2;

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);
transcriptFormats.set("grok", grokUsageFormat);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const PersistedSummaryCacheFile = Schema.Struct({
  version: Schema.Literal(1),
  contractVersion: Schema.Number,
  scanCacheSize: Schema.Number,
  scanCacheMtimeMs: Schema.Number,
  ratesCacheSize: Schema.Number,
  ratesCacheMtimeMs: Schema.Number,
  entries: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      summary: UsageSummary,
    }),
  ),
});
const decodePersistedSummaryCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedSummaryCacheFile),
);
const encodePersistedSummaryCache = Schema.encodeEffect(
  Schema.fromJsonString(PersistedSummaryCacheFile),
);

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

// The retired Grok driver always resolves as disabled, so its usage follows the saved flags instead.
function grokInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "enabled" | "config">,
): boolean {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  return (
    instance.enabled !== false &&
    configEnabled !== false &&
    (instance.enabled === true || configEnabled === true)
  );
}

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

interface FileMeta {
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
  readonly uniqueDedupeKeys: readonly string[];
  readonly hasDedupeKey: boolean;
  readonly hasInternalDuplicateKey: boolean;
  readonly hasUnresolvedTier: boolean;
  readonly sessionIds: readonly string[];
  isolatedAtCollisionVersion: number;
  isolated: boolean;
}

const fileMetaCache = new WeakMap<CachedFile, FileMeta>();

function getFileMeta(entry: CachedFile): FileMeta {
  let meta = fileMetaCache.get(entry);
  if (meta !== undefined) return meta;
  let minTimestampMs = Number.POSITIVE_INFINITY;
  let maxTimestampMs = Number.NEGATIVE_INFINITY;
  let hasUnresolvedTier = false;
  let hasInternalDuplicateKey = false;
  const dedupeKeys = new Set<string>();
  const sessionIds = new Set<string>();
  const visit = (records: readonly UsageRecord[]) => {
    for (const record of records) {
      if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
      if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
      if (record.dedupeKey !== null) {
        if (dedupeKeys.has(record.dedupeKey)) hasInternalDuplicateKey = true;
        else dedupeKeys.add(record.dedupeKey);
      }
      if (record.unresolvedServiceTierTurnId !== undefined) hasUnresolvedTier = true;
      if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
    }
  };
  visit(entry.records);
  visit(entry.tailRecords);
  const uniqueDedupeKeys = [...dedupeKeys];
  meta = {
    minTimestampMs,
    maxTimestampMs,
    uniqueDedupeKeys,
    hasDedupeKey: uniqueDedupeKeys.length > 0,
    hasInternalDuplicateKey,
    hasUnresolvedTier,
    sessionIds: [...sessionIds],
    isolatedAtCollisionVersion: -1,
    isolated: false,
  };
  fileMetaCache.set(entry, meta);
  return meta;
}

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly {
    readonly records: readonly UsageRecord[];
    readonly cached?: CachedFile;
  }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    if (file.cached !== undefined) {
      if (!sharedSessionProviders.has(file.cached.provider)) continue;
      for (const sessionId of getFileMeta(file.cached).sessionIds) {
        const first = firstFile.get(sessionId);
        if (first === undefined) firstFile.set(sessionId, index);
        else if (first !== index) shared.add(sessionId);
      }
      continue;
    }
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  let fileCacheVersion = 0;
  let persistedFileCacheVersion = -1;
  let dedupeCollisionVersion = 0;
  const dedupeKeyCounts = new Map<string, number>();
  const fileRollupCache = new WeakMap<CachedFile, Map<string, PreAggregatedFileRollup>>();

  const removeDedupeCounts = (entry: CachedFile) => {
    for (const key of getFileMeta(entry).uniqueDedupeKeys) {
      const count = dedupeKeyCounts.get(key);
      if (count === undefined) continue;
      if (count <= 1) dedupeKeyCounts.delete(key);
      else {
        dedupeKeyCounts.set(key, count - 1);
        if (count === 2) dedupeCollisionVersion += 1;
      }
    }
  };
  const addDedupeCounts = (entry: CachedFile) => {
    for (const key of getFileMeta(entry).uniqueDedupeKeys) {
      const next = (dedupeKeyCounts.get(key) ?? 0) + 1;
      dedupeKeyCounts.set(key, next);
      if (next === 2) dedupeCollisionVersion += 1;
    }
  };
  const setFileCache = (filePath: string, entry: CachedFile) => {
    const previous = fileCache.get(filePath);
    if (previous !== undefined) {
      removeDedupeCounts(previous);
      if (previous.provider !== entry.provider) {
        // Another provider took over this path in fileCache; invalidate the old provider's
        // freshness markers for enclosing directories so maxStaleMs cannot reuse empty cache.
        const prevPrefix = `${previous.provider}\0`;
        for (const key of lastFullScans.keys()) {
          if (
            key.startsWith(prevPrefix) &&
            isWithinDirectory(filePath, key.slice(prevPrefix.length))
          ) {
            lastFullScans.delete(key);
          }
        }
      }
    }
    addDedupeCounts(entry);
    fileCache.set(filePath, entry);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
  };
  const deleteFileCache = (filePath: string): boolean => {
    const previous = fileCache.get(filePath);
    if (previous === undefined) return false;
    removeDedupeCounts(previous);
    fileCache.delete(filePath);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
    return true;
  };
  const isIsolatedCachedFile = (entry: CachedFile): boolean => {
    if (entry.tailRecords.length > 0) return false;
    const meta = getFileMeta(entry);
    if (meta.hasUnresolvedTier || meta.hasInternalDuplicateKey) return false;
    if (meta.isolatedAtCollisionVersion === dedupeCollisionVersion) return meta.isolated;
    let isolated = true;
    for (const key of meta.uniqueDedupeKeys) {
      if (dedupeKeyCounts.get(key) !== 1) {
        isolated = false;
        break;
      }
    }
    meta.isolated = isolated;
    meta.isolatedAtCollisionVersion = dedupeCollisionVersion;
    return isolated;
  };

  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  // Recent completed disk scans per transcript directory (widest + latest) for `maxStaleMs` reuse.
  const lastFullScans = new Map<
    string,
    Array<{ readonly scannedAtMs: number; readonly windowStartMs: number }>
  >();
  let lastScanReaderFreshAtMs = 0;
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const recordFullScan = (source: TranscriptSource, windowStartMs: number, scannedAtMs: number) => {
    const key = coverageKey(source);
    const current = lastFullScans.get(key) ?? [];
    // Drop entries superseded by this scan (narrower or equal window, older timestamp) and cap history.
    const kept = current.filter((entry) => entry.windowStartMs < windowStartMs).slice(-31);
    kept.push({ scannedAtMs, windowStartMs });
    lastFullScans.set(key, kept);
  };
  const freshFullScanAtMs = (
    source: TranscriptSource,
    windowStartMs: number,
    nowMs: number,
    maxStaleMs: number,
  ): number | undefined => {
    const entries = lastFullScans.get(coverageKey(source));
    if (entries === undefined) return undefined;
    let newest: number | undefined;
    for (const entry of entries) {
      if (entry.windowStartMs <= windowStartMs && nowMs - entry.scannedAtMs <= maxStaleMs) {
        if (newest === undefined || entry.scannedAtMs > newest) newest = entry.scannedAtMs;
      }
    }
    return newest;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const summaryCachePath = path.join(config.stateDir, SUMMARY_DISK_CACHE_FILE_NAME);
  const statFingerprint = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.map((info) => ({
        size: Number(info.size),
        mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
      })),
      Effect.catchCause(() => Effect.succeed({ size: 0, mtimeMs: 0 })),
    );
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = bundledModelRates;
  let ratesVersion = 0;
  let persistedRatesVersion = 0;
  let ratesFileUpdatedSinceBoot = false;
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "cached";
  const ratesLock = yield* Semaphore.make(1);

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: ratesFetchedAtMs === null ? "Bundled pricing" : LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        rates = new Map([...bundledModelRates, ...parsed]);
        ratesVersion += 1;
        persistedRatesVersion = ratesVersion;
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const fetchAndSaveRates = Effect.fn("UsageService.fetchAndSaveRates")(function* () {
    const now = yield* Clock.currentTimeMillis;
    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    rates = new Map([...bundledModelRates, ...fetched.parsed]);
    ratesVersion += 1;
    ratesFileUpdatedSinceBoot = true;
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    const savedRatesVersion = ratesVersion;
    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.tap(() =>
        Effect.sync(() => {
          persistedRatesVersion = savedRatesVersion;
        }),
      ),
      Effect.ignoreCause,
    );
  });

  const refreshRates = Effect.gen(function* () {
    yield* loadSavedRates;
    yield* ratesLock.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const lastAttempt = ratesLastFailedAtMs ?? ratesFetchedAtMs;
        if (lastAttempt === null || now - lastAttempt >= RATES_REFRESH_FLOOR_MS) {
          yield* fetchAndSaveRates();
        }
      }),
    );
    return pricing();
  }).pipe(Effect.withSpan("UsageService.refreshRates"));

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  // Only enabled instances, and only those the user allowed; the rest are never read.
  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
    access: "allowed" | "unasked" = "allowed",
  ) {
    const entries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const defaultId = defaultInstanceIdForDriver(driver.driverKind);
    if (
      driver.metadata.hasDefaultInstance !== false &&
      !Object.hasOwn(settings.providerInstances, defaultId)
    ) {
      entries.push([defaultId, { driver: driver.driverKind }]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const unwoundDriver = UNWOUND_HOST_USAGE_DRIVERS.has(driver.driverKind);
    const usageHostEnvironment = unwoundDriver
      ? anchorClaudeHomeInEnvironment(
          composeWorkspaceConsumerEnv({
            kind: "provider",
            baseEnv: hostEnvironment,
            isWindows,
            delta: {},
          }).env,
          platform,
          path,
        )
      : hostEnvironment;
    const fallbackHome = yield* HostProcess.HomeDirectory;
    const rawUsageHomeDirectory = unwoundDriver
      ? claudeUnwoundHomeDirectory(hostEnvironment, usageHostEnvironment, fallbackHome, isWindows)
      : fallbackHome;
    // S336: Anchor cwd-relative host HOME/USERPROFILE before expanding `~` in instance overrides
    // so usage discovery searches the exact same profile tree as Claude launch.
    const usageHomeDirectory =
      unwoundDriver && isCwdDependentClaudePath(rawUsageHomeDirectory, isWindows)
        ? anchorClaudeHomePath(rawUsageHomeDirectory, platform, path)
        : rawUsageHomeDirectory;
    return yield* Effect.forEach(
      entries.filter(
        ([, instance]) =>
          resolveProviderInstanceEnabled(instance) &&
          (access === "allowed"
            ? instance.usageAccess === "allowed"
            : instance.usageAccess === undefined),
      ),
      Effect.fnUntraced(function* ([id, instance]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId: ProviderInstanceId.make(id),
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            usageHostEnvironment,
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, usageHomeDirectory)),
          configured: Object.hasOwn(settings.providerInstances, id),
        };
        return instanceConfig;
      }),
    );
  });

  const projectStoreOption = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const existingProcessRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const childProcessSpawnerOption = yield* Effect.serviceOption(
    ChildProcessSpawner.ChildProcessSpawner,
  );
  const gitMetadataProcessRunner = Option.isSome(existingProcessRunner)
    ? existingProcessRunner.value
    : Option.isSome(childProcessSpawnerOption)
      ? yield* ProcessRunner.make().pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            childProcessSpawnerOption.value,
          ),
        )
      : undefined;
  const blockedUsageGitFiles = new Map<string, number>();
  const MAX_USAGE_GIT_FILE_BYTES = 16 * 1024;
  const USAGE_GIT_FILE_DEADLINE_MS = 750;
  const USAGE_BLOCKED_GIT_FILE_RETRY_MS = 60_000;
  const MAX_USAGE_BLOCKED_GIT_FILES = 256;
  const MAX_USAGE_LINKED_WORKTREE_ENTRIES = 64;

  const posixHostHelperEnv = composeWorkspaceConsumerEnv({
    kind: "provider",
    baseEnv: hostEnvironment,
    isWindows: false,
    delta: {},
  }).env;
  const resolvePinnedPosixCat = yield* Effect.cached(
    Effect.gen(function* () {
      const resolved = yield* resolveCommandPath("cat", { env: posixHostHelperEnv }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.orElseSucceed(() => null),
      );
      if (resolved !== null) {
        return anchorResolvedExecutablePath(resolved, "linux");
      }
      return (yield* fileSystem.exists("/bin/cat").pipe(Effect.orElseSucceed(() => false)))
        ? "/bin/cat"
        : undefined;
    }),
  );

  const USAGE_GIT_DISCOVERY_DEADLINE_MS = 1_500;
  // Incomplete discovery retains prior roots. Project-list generations fence old scans
  // even when a removed project had no cache entry to tombstone.
  let nextClaudeExpansionGeneration = 0;
  const latestProjectListGenerationByInstance = new Map<string, number>();
  const knownClaudeExpandedDirsByInstance = new Map<
    string,
    Map<
      string,
      {
        readonly dirs: ReadonlyArray<{ readonly dir: string }> | null;
        readonly generation: number;
      }
    >
  >();
  // R65 + R66 + R67: Track the highest scan generation that positively verified each
  // `(projectKey, dirKey)` across BOTH complete and incomplete scans (bounded across instances,
  // projects, and directories, and pruned on complete scans) so stale rejections never drop or
  // prune newly verified roots and changed/removed instance keys never leak unboundedly.
  const MAX_CLAUDE_EXPANSION_INSTANCES = 128;
  const MAX_VERIFIED_DIRS_PER_PROJECT = 256;
  const verifiedClaudeDirGenerationByInstance = new Map<string, Map<string, Map<string, number>>>();
  const touchClaudeInstanceCacheKey = (instanceCacheKey: string) => {
    const known = knownClaudeExpandedDirsByInstance.get(instanceCacheKey);
    if (known !== undefined) {
      knownClaudeExpandedDirsByInstance.delete(instanceCacheKey);
      knownClaudeExpandedDirsByInstance.set(instanceCacheKey, known);
    }
    const verified = verifiedClaudeDirGenerationByInstance.get(instanceCacheKey);
    if (verified !== undefined) {
      verifiedClaudeDirGenerationByInstance.delete(instanceCacheKey);
      verifiedClaudeDirGenerationByInstance.set(instanceCacheKey, verified);
    }
    const listGen = latestProjectListGenerationByInstance.get(instanceCacheKey);
    if (listGen !== undefined) {
      latestProjectListGenerationByInstance.delete(instanceCacheKey);
      latestProjectListGenerationByInstance.set(instanceCacheKey, listGen);
    }
    while (knownClaudeExpandedDirsByInstance.size > MAX_CLAUDE_EXPANSION_INSTANCES) {
      const oldest = knownClaudeExpandedDirsByInstance.keys().next();
      if (oldest.done) break;
      knownClaudeExpandedDirsByInstance.delete(oldest.value);
      verifiedClaudeDirGenerationByInstance.delete(oldest.value);
      latestProjectListGenerationByInstance.delete(oldest.value);
    }
    while (verifiedClaudeDirGenerationByInstance.size > MAX_CLAUDE_EXPANSION_INSTANCES) {
      const oldest = verifiedClaudeDirGenerationByInstance.keys().next();
      if (oldest.done) break;
      verifiedClaudeDirGenerationByInstance.delete(oldest.value);
      knownClaudeExpandedDirsByInstance.delete(oldest.value);
      latestProjectListGenerationByInstance.delete(oldest.value);
    }
    while (latestProjectListGenerationByInstance.size > MAX_CLAUDE_EXPANSION_INSTANCES) {
      const oldest = latestProjectListGenerationByInstance.keys().next();
      if (oldest.done) break;
      latestProjectListGenerationByInstance.delete(oldest.value);
      knownClaudeExpandedDirsByInstance.delete(oldest.value);
      verifiedClaudeDirGenerationByInstance.delete(oldest.value);
    }
  };
  const isRejectionSupersededByNewerVerification = (
    instanceCacheKey: string,
    projectKey: string,
    dirKey: string,
    generation: number,
  ): boolean => {
    const verifiedGeneration = verifiedClaudeDirGenerationByInstance
      .get(instanceCacheKey)
      ?.get(projectKey)
      ?.get(dirKey);
    return verifiedGeneration !== undefined && verifiedGeneration > generation;
  };
  const recordVerifiedClaudeProjectDirs = (
    instanceCacheKey: string,
    projectKey: string,
    dirs: ReadonlyArray<{ readonly dir: string }>,
    generation: number,
    isWindows: boolean,
  ) => {
    if ((latestProjectListGenerationByInstance.get(instanceCacheKey) ?? Infinity) > generation)
      return;
    if (dirs.length === 0) return;
    let byProject = verifiedClaudeDirGenerationByInstance.get(instanceCacheKey);
    if (byProject === undefined) {
      byProject = new Map();
      verifiedClaudeDirGenerationByInstance.set(instanceCacheKey, byProject);
    }
    let byDir = byProject.get(projectKey);
    if (byDir === undefined) {
      byDir = new Map();
    } else {
      byProject.delete(projectKey);
    }
    for (const entry of dirs) {
      const key = isWindows ? entry.dir.toLowerCase() : entry.dir;
      const prev = byDir.get(key) ?? 0;
      const nextGen = generation > prev ? generation : prev;
      byDir.delete(key);
      byDir.set(key, nextGen);
      if (byDir.size > MAX_VERIFIED_DIRS_PER_PROJECT) {
        const oldestDir = byDir.keys().next();
        if (!oldestDir.done) byDir.delete(oldestDir.value);
      }
    }
    byProject.set(projectKey, byDir);
    if (byProject.size > 256) {
      const oldest = byProject.keys().next();
      if (!oldest.done) byProject.delete(oldest.value);
    }
    touchClaudeInstanceCacheKey(instanceCacheKey);
  };
  const setClaudeProjectExpansion = (
    instanceCacheKey: string,
    byProject: Map<
      string,
      {
        readonly dirs: ReadonlyArray<{ readonly dir: string }> | null;
        readonly generation: number;
      }
    >,
    projectKey: string,
    dirs: ReadonlyArray<{ readonly dir: string }> | null,
    generation: number,
    isWindows: boolean,
  ) => {
    if ((latestProjectListGenerationByInstance.get(instanceCacheKey) ?? Infinity) > generation)
      return;
    const existing = byProject.get(projectKey);
    if (existing !== undefined && existing.generation > generation) return;
    byProject.delete(projectKey);
    byProject.set(projectKey, { dirs, generation });
    // R66: Prune obsolete per-root verification entries on complete scans or project eviction
    // (preserving only currently active roots and any entries verified by a newer generation).
    const verifiedByProject = verifiedClaudeDirGenerationByInstance.get(instanceCacheKey);
    const verifiedByDir = verifiedByProject?.get(projectKey);
    if (verifiedByDir !== undefined) {
      const activeKeys =
        dirs === null
          ? null
          : new Set(dirs.map((entry) => (isWindows ? entry.dir.toLowerCase() : entry.dir)));
      for (const [dirKey, verifiedGen] of verifiedByDir) {
        if (verifiedGen <= generation && (activeKeys === null || !activeKeys.has(dirKey))) {
          verifiedByDir.delete(dirKey);
        }
      }
      if (verifiedByDir.size === 0) {
        verifiedByProject?.delete(projectKey);
      }
    }
    if (byProject.size > 256) {
      const oldest = byProject.keys().next();
      if (!oldest.done) {
        byProject.delete(oldest.value);
        verifiedByProject?.delete(oldest.value);
      }
    }
  };
  // R63 + R65 + R66: Prune positively rejected roots from an existing cached project entry fenced by
  // newer complete evidence for that project AND newer per-root verification from incomplete scans.
  const pruneClaudeProjectRejectedDirs = (
    instanceCacheKey: string,
    byProject: Map<
      string,
      {
        readonly dirs: ReadonlyArray<{ readonly dir: string }> | null;
        readonly generation: number;
      }
    >,
    projectKey: string,
    rejectedDirKeys: ReadonlySet<string>,
    generation: number,
    isWindows: boolean,
  ) => {
    if ((latestProjectListGenerationByInstance.get(instanceCacheKey) ?? Infinity) > generation)
      return;
    const existing = byProject.get(projectKey);
    if (existing === undefined || existing.dirs === null || existing.generation > generation)
      return;
    const retained = existing.dirs.filter((entry) => {
      const key = isWindows ? entry.dir.toLowerCase() : entry.dir;
      return (
        !rejectedDirKeys.has(key) ||
        isRejectionSupersededByNewerVerification(instanceCacheKey, projectKey, key, generation)
      );
    });
    if (retained.length === existing.dirs.length) return;
    byProject.set(projectKey, { dirs: retained, generation: existing.generation });
  };
  // S364 + R48 + R51: Read Git metadata files (.git, commondir, gitdir) with a strict byte limit
  // and per-file/scan-wide deadline outside the libuv thread pool on POSIX, distinguishing timeouts
  // from empty/missing files so linked-worktree discovery never treats a timeout as "no worktrees".
  const readBoundedGitFile = Effect.fnUntraced(function* (
    filePath: string,
    isWindows: boolean,
    deadlineMs: number = USAGE_GIT_FILE_DEADLINE_MS,
  ): Effect.fn.Return<
    | { readonly kind: "ok"; readonly content: string }
    | { readonly kind: "notFound" }
    | { readonly kind: "timedOut" }
    | { readonly kind: "failed" }
  > {
    if (deadlineMs <= 0) return { kind: "timedOut" } as const;
    const effectiveDeadlineMs = Math.min(USAGE_GIT_FILE_DEADLINE_MS, deadlineMs);
    let remainingDeadlineMs = effectiveDeadlineMs;
    if (!isWindows && gitMetadataProcessRunner !== undefined) {
      const resolveStartedAt = yield* Clock.currentTimeMillis;
      const pinnedCatOption = yield* resolvePinnedPosixCat.pipe(
        Effect.timeoutOption(`${effectiveDeadlineMs} millis`),
      );
      const now = yield* Clock.currentTimeMillis;
      remainingDeadlineMs = effectiveDeadlineMs - Math.max(0, now - resolveStartedAt);
      if (remainingDeadlineMs <= 0 || Option.isNone(pinnedCatOption)) {
        return { kind: "timedOut" } as const;
      }
      const pinnedCat = pinnedCatOption.value;
      if (pinnedCat !== undefined) {
        if ((blockedUsageGitFiles.get(filePath) ?? 0) > now) {
          return { kind: "timedOut" } as const;
        }
        blockedUsageGitFiles.delete(filePath);
        type BoundedGitFileResult =
          | { readonly kind: "ok"; readonly content: string }
          | { readonly kind: "notFound" }
          | { readonly kind: "timedOut" }
          | { readonly kind: "failed" };
        return yield* gitMetadataProcessRunner
          .run({
            command: pinnedCat,
            args: ["--", filePath],
            env: posixHostHelperEnv,
            extendEnv: false,
            timeout: `${remainingDeadlineMs} millis`,
            timeoutBehavior: "timedOutResult",
            maxOutputBytes: MAX_USAGE_GIT_FILE_BYTES,
            outputMode: "error",
          })
          .pipe(
            Effect.flatMap((result): Effect.Effect<BoundedGitFileResult> => {
              if (result.timedOut) {
                if (blockedUsageGitFiles.size >= MAX_USAGE_BLOCKED_GIT_FILES) {
                  blockedUsageGitFiles.delete(blockedUsageGitFiles.keys().next().value!);
                }
                blockedUsageGitFiles.set(filePath, now + USAGE_BLOCKED_GIT_FILE_RETRY_MS);
                return Effect.succeed({ kind: "timedOut" });
              }
              if (result.stdoutTruncated) {
                return Effect.succeed({ kind: "failed" });
              }
              if (result.code === 0) {
                return Effect.succeed({ kind: "ok", content: result.stdout });
              }
              // R53: Distinguish a missing file (clean ENOENT) from a real I/O/permission error so
              // transient metadata read failures never erase retained directories.
              return fileSystem.stat(filePath).pipe(
                Effect.match({
                  onSuccess: (): BoundedGitFileResult => ({ kind: "failed" }),
                  onFailure: (error): BoundedGitFileResult =>
                    error.reason._tag === "NotFound" ? { kind: "notFound" } : { kind: "failed" },
                }),
                Effect.timeoutOption("100 millis"),
                Effect.map((outcome): BoundedGitFileResult =>
                  Option.isSome(outcome) ? outcome.value : { kind: "timedOut" },
                ),
              );
            }),
            Effect.orElseSucceed((): BoundedGitFileResult => ({ kind: "failed" })),
          );
      }
    }
    if (remainingDeadlineMs <= 0) {
      return { kind: "timedOut" } as const;
    }
    // R35 + R36 + R54: Open non-blockingly (`O_RDONLY | O_NONBLOCK` on POSIX so FIFOs cannot pin a
    // libuv worker), fstat the opened handle, read at most `MAX_USAGE_GIT_FILE_BYTES + 1` bytes,
    // and preserve `not-found` vs `error`/`too-large`/`not-regular` so I/O failures never erase
    // retained worktree directories.
    return yield* Effect.promise(() =>
      readBoundedRegularFileDetailed(filePath, MAX_USAGE_GIT_FILE_BYTES),
    ).pipe(
      Effect.timeoutOption(`${remainingDeadlineMs} millis`),
      Effect.map((maybe) => {
        if (Option.isNone(maybe)) return { kind: "timedOut" } as const;
        switch (maybe.value.status) {
          case "ok":
            return { kind: "ok", content: maybe.value.content } as const;
          case "not-found":
            return { kind: "notFound" } as const;
          default:
            return { kind: "failed" } as const;
        }
      }),
      Effect.orElseSucceed(() => ({ kind: "failed" }) as const),
    );
  });

  const usageHomeDirectoryForInstance = Effect.fnUntraced(function* (
    driverKind: string,
    instanceEnvironment: NodeJS.ProcessEnv,
  ) {
    const fallbackHome = yield* HostProcess.HomeDirectory;
    if (!UNWOUND_HOST_USAGE_DRIVERS.has(driverKind)) return fallbackHome;
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const resolved = claudeUnwoundHomeDirectory(
      hostEnvironment,
      instanceEnvironment,
      fallbackHome,
      isWindows,
    );
    return isCwdDependentClaudePath(resolved, isWindows)
      ? anchorClaudeHomePath(resolved, platform, path)
      : resolved;
  });

  // S287: Share one directory resolver between consent prompts (`accessRequests`) and spend
  // aggregation (`resolveTranscriptDirs`), including workspace-relative `CLAUDE_CONFIG_DIR`
  // roots across known projects when `ProjectStore` is available.
  const resolveUsageReaderDirectories = Effect.fnUntraced(function* <Config, R>(
    driver: ProviderDriver<Config, unknown, R>,
    reader: Extract<
      NonNullable<ProviderDriver<Config, unknown, R>["usage"]>,
      { kind: "transcripts" }
    >,
    instance: ProviderUsageInstance<Config>,
    options: { readonly awaitRefresh: boolean; readonly discoveryDeadlineAtMs?: number },
  ) {
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const instanceHome = yield* usageHomeDirectoryForInstance(
      driver.driverKind,
      instance.environment,
    );
    const baseDirs = yield* reader
      .directories(instance, options)
      .pipe(Effect.provideService(HostProcess.HomeDirectory, instanceHome));
    if (driver.driverKind !== "claudeAgent" || Option.isNone(projectStoreOption)) {
      return { dirs: baseDirs, incomplete: false } as const;
    }
    const claudeHomePath =
      typeof (instance.config as { readonly homePath?: unknown } | undefined)?.homePath === "string"
        ? ((instance.config as { readonly homePath: string }).homePath ?? "")
        : "";
    if (!hasCwdDependentClaudeConfigDir(claudeHomePath, instance.environment, isWindows)) {
      return { dirs: baseDirs, incomplete: false } as const;
    }
    const effectiveClaudeConfigDir =
      claudeEnvValue(instance.environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim() ?? "";
    const instanceCacheKey = `${driver.driverKind}\0${instance.instanceId}\0${claudeHomePath}\0${instanceHome}\0${effectiveClaudeConfigDir}`;
    const scanGeneration = ++nextClaudeExpansionGeneration;
    // Reserve the fence before listing. An evicted reservation cannot be reacquired by its
    // delayed owner, and a later reservation always starts at a higher generation.
    if (!latestProjectListGenerationByInstance.has(instanceCacheKey)) {
      latestProjectListGenerationByInstance.set(instanceCacheKey, scanGeneration);
    }
    touchClaudeInstanceCacheKey(instanceCacheKey);
    const latestListGeneration = () =>
      latestProjectListGenerationByInstance.get(instanceCacheKey) ?? Infinity;
    const projectsOutcome = yield* projectStoreOption.value.list().pipe(Effect.result);
    const retainedExpansion = () => {
      const seen = new Set(
        baseDirs.map((entry) => (isWindows ? entry.dir.toLowerCase() : entry.dir)),
      );
      const expanded = [...baseDirs];
      for (const projectRecord of knownClaudeExpandedDirsByInstance
        .get(instanceCacheKey)
        ?.values() ?? []) {
        if (projectRecord.dirs === null) continue;
        for (const knownEntry of projectRecord.dirs) {
          const key = isWindows ? knownEntry.dir.toLowerCase() : knownEntry.dir;
          if (seen.has(key)) continue;
          seen.add(key);
          expanded.push(knownEntry);
        }
      }
      return { dirs: expanded, incomplete: true } as const;
    };
    if (projectsOutcome._tag === "Failure" || latestListGeneration() > scanGeneration) {
      return retainedExpansion();
    }
    const projects = projectsOutcome.success;
    latestProjectListGenerationByInstance.set(instanceCacheKey, scanGeneration);
    if (projects.length === 0) {
      const existingByProject = knownClaudeExpandedDirsByInstance.get(instanceCacheKey);
      if (existingByProject !== undefined) {
        for (const [cachedProjectKey, cachedRecord] of Array.from(existingByProject)) {
          if (cachedRecord.generation <= scanGeneration) {
            setClaudeProjectExpansion(
              instanceCacheKey,
              existingByProject,
              cachedProjectKey,
              null,
              scanGeneration,
              isWindows,
            );
          }
        }
      }
      return { dirs: baseDirs, incomplete: false } as const;
    }
    const seen = new Set(
      baseDirs.map((entry) => (isWindows ? entry.dir.toLowerCase() : entry.dir)),
    );
    const expanded = [...baseDirs];
    // S305 + S334 + S347 + S362 + S364 + R51 + R53: Also visit linked Git worktrees of known
    // projects (matching AgentSessionScanner) with physical cwd resolution, --separate-git-dir
    // support, a single shared 64-entry scan budget, bounded non-blocking Git metadata reads,
    // and per-project retention so deleted projects are evicted even under persistent truncation.
    let discoveryIncomplete = false;
    let currentProjectIncomplete = false;
    const markIncomplete = () => {
      discoveryIncomplete = true;
      currentProjectIncomplete = true;
    };
    const isNotFoundError = (error: unknown): boolean =>
      typeof error === "object" &&
      error !== null &&
      "reason" in error &&
      typeof (error as { readonly reason?: unknown }).reason === "object" &&
      (error as { readonly reason?: { readonly _tag?: unknown } | null }).reason?._tag ===
        "NotFound";
    // R46 + R48 + R49 + R51 + R53: Resolve symlinks to their physical directory before expanding a
    // relative `CLAUDE_CONFIG_DIR` or traversing relative `gitdir:` metadata, enforce one shared
    // scan-wide deadline across ALL filesystem operations, and mark non-NotFound errors incomplete.
    const discoveryDeadlineAtMs =
      options.discoveryDeadlineAtMs ??
      (yield* Clock.currentTimeMillis) + USAGE_GIT_DISCOVERY_DEADLINE_MS;
    const remainingDiscoveryBudgetMs = Effect.map(
      Clock.currentTimeMillis,
      (now) => discoveryDeadlineAtMs - now,
    );
    const withDiscoveryBudget = <A, E, R2>(
      effect: Effect.Effect<A, E, R2>,
      fallback: A,
    ): Effect.Effect<A, never, R2> =>
      remainingDiscoveryBudgetMs.pipe(
        Effect.flatMap((budgetMs) =>
          budgetMs <= 0
            ? Effect.sync(() => {
                markIncomplete();
                return fallback;
              })
            : effect.pipe(
                Effect.timeoutOption(`${budgetMs} millis`),
                Effect.map((maybe) => {
                  if (Option.isSome(maybe)) return maybe.value;
                  markIncomplete();
                  return fallback;
                }),
                Effect.catch((error) =>
                  Effect.sync(() => {
                    if (!isNotFoundError(error)) {
                      markIncomplete();
                    }
                    return fallback;
                  }),
                ),
              ),
        ),
      );
    const beforeDiscoveryDeadline = <A, E, R2>(effect: Effect.Effect<A, E, R2>) =>
      remainingDiscoveryBudgetMs.pipe(
        Effect.flatMap((budgetMs) =>
          budgetMs <= 0
            ? Effect.undefined
            : effect.pipe(
                Effect.timeoutOption(`${budgetMs} millis`),
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              ),
        ),
      );
    const resolvePhysicalGitDir = (base: string, target: string) =>
      beforeDiscoveryDeadline(
        resolveGitDirectoryPointer(base, target, isWindows).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
    let cachedByProject = knownClaudeExpandedDirsByInstance.get(instanceCacheKey);
    if (cachedByProject === undefined) {
      cachedByProject = new Map();
      knownClaudeExpandedDirsByInstance.set(instanceCacheKey, cachedByProject);
    }
    touchClaudeInstanceCacheKey(instanceCacheKey);
    const activeProjectKeys = new Set<string>();
    // R55 + R61: Share discovered roots, positively rejected roots, AND incompleteness across
    // projects pointing to the same Git common directory so failures retain only unverified roots.
    const commonGitDirOutcomes = new Map<
      string,
      {
        readonly roots: ReadonlyArray<string>;
        readonly rejectedRoots: ReadonlyArray<string>;
        readonly incomplete: boolean;
      }
    >();
    let remainingWorktreeBudget = MAX_USAGE_LINKED_WORKTREE_ENTRIES;
    // R66: Pre-classify projects so non-linked checkouts (including `--separate-git-dir`) claim
    // their common Git directory BEFORE linked worktrees run, preventing a linked worktree from
    // falling back to `dirname(commonGitDir)` when the real main checkout is a known project.
    const preparedProjects: Array<{
      readonly projectKey: string;
      readonly physicalWorkspaceRoot: string;
      readonly projectWorkspaceRoots: Array<string>;
      readonly seenProjectRoots: Set<string>;
      readonly addProjectWorkspaceRoot: (dir: string) => void;
      readonly addProjectWorkspaceRootWithPhysical: (dir: string) => Effect.Effect<string>;
      readonly commonGitDir: string | undefined;
      readonly isLinkedWorktree: boolean;
      readonly initialIncomplete: boolean;
    }> = [];
    for (const project of projects) {
      currentProjectIncomplete = false;
      const workspaceRoot = path.resolve(expandHomePath(project.workspaceRoot, instanceHome));
      const projectKey = isWindows ? workspaceRoot.toLowerCase() : workspaceRoot;
      activeProjectKeys.add(projectKey);
      const projectWorkspaceRoots: Array<string> = [];
      const seenProjectRoots = new Set<string>();
      const addProjectWorkspaceRoot = (dir: string) => {
        const normalized = path.resolve(dir);
        const key = isWindows ? normalized.toLowerCase() : normalized;
        if (seenProjectRoots.has(key)) return;
        seenProjectRoots.add(key);
        projectWorkspaceRoots.push(normalized);
      };
      const addProjectWorkspaceRootWithPhysical = Effect.fnUntraced(function* (dir: string) {
        const physical = yield* withDiscoveryBudget(
          resolvePhysicalDirectoryPath(dir, isWindows).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
          undefined,
        );
        if (physical === undefined) {
          // R56: `resolvePhysicalDirectoryPath` swallows non-NotFound errors and returns
          // `undefined`; confirm clean ENOENT before accepting a lexical fallback as complete.
          const cleanNotFound = yield* withDiscoveryBudget(
            fileSystem.stat(dir).pipe(
              Effect.as(false),
              Effect.catch((error) => Effect.succeed(isNotFoundError(error))),
            ),
            false,
          );
          if (!cleanNotFound) {
            markIncomplete();
          }
          addProjectWorkspaceRoot(dir);
          return dir;
        }
        addProjectWorkspaceRoot(physical);
        return physical;
      });
      const physicalWorkspaceRoot = yield* addProjectWorkspaceRootWithPhysical(workspaceRoot);
      const projectBudgetMs = yield* remainingDiscoveryBudgetMs;
      let commonGitDir: string | undefined;
      let isLinkedWorktree = false;
      if (projectBudgetMs <= 0) {
        markIncomplete();
      } else {
        const dotGitPath = path.join(physicalWorkspaceRoot, ".git");
        const dotGitStat = yield* withDiscoveryBudget(fileSystem.stat(dotGitPath), undefined);
        if (dotGitStat !== undefined) {
          if (dotGitStat.type === "Directory") {
            commonGitDir = dotGitPath;
          } else if (dotGitStat.type === "File") {
            const gitFileResult = yield* readBoundedGitFile(
              dotGitPath,
              isWindows,
              yield* remainingDiscoveryBudgetMs,
            );
            const gitfileTarget =
              gitFileResult.kind === "ok" ? parseGitfileTarget(gitFileResult.content) : undefined;
            const gitDir =
              gitfileTarget === undefined
                ? undefined
                : yield* resolvePhysicalGitDir(physicalWorkspaceRoot, gitfileTarget);
            if (gitDir === undefined) {
              markIncomplete();
            } else {
              const commondirResult = yield* readBoundedGitFile(
                path.join(gitDir, "commondir"),
                isWindows,
                yield* remainingDiscoveryBudgetMs,
              );
              if (commondirResult.kind === "notFound") {
                commonGitDir = gitDir;
              } else if (commondirResult.kind === "ok") {
                const target = stripGitMetadataTrailingNewlines(commondirResult.content);
                commonGitDir =
                  target === "" ? undefined : yield* resolvePhysicalGitDir(gitDir, target);
                isLinkedWorktree = commonGitDir !== undefined;
                if (!isLinkedWorktree) markIncomplete();
              } else {
                markIncomplete();
              }
            }
          } else {
            markIncomplete();
          }
        }
      }
      preparedProjects.push({
        projectKey,
        physicalWorkspaceRoot,
        projectWorkspaceRoots,
        seenProjectRoots,
        addProjectWorkspaceRoot,
        addProjectWorkspaceRootWithPhysical,
        commonGitDir,
        isLinkedWorktree,
        initialIncomplete: currentProjectIncomplete,
      });
    }
    const orderedProjects = [
      ...preparedProjects.filter((entry) => !entry.isLinkedWorktree),
      ...preparedProjects.filter((entry) => entry.isLinkedWorktree),
    ];
    for (const prepared of orderedProjects) {
      const {
        projectKey,
        physicalWorkspaceRoot,
        projectWorkspaceRoots,
        addProjectWorkspaceRoot,
        addProjectWorkspaceRootWithPhysical,
        commonGitDir,
        isLinkedWorktree,
        initialIncomplete,
      } = prepared;
      currentProjectIncomplete = initialIncomplete;
      const projectRejectedRoots: Array<string> = [];
      {
        if (commonGitDir !== undefined) {
          const canonicalCommon = yield* withDiscoveryBudget(
            fileSystem.realPath(commonGitDir),
            commonGitDir,
          );
          const commonKey = isWindows ? canonicalCommon.toLowerCase() : canonicalCommon;
          const cachedOutcome = commonGitDirOutcomes.get(commonKey);
          if (cachedOutcome !== undefined) {
            for (const sharedRoot of cachedOutcome.roots) {
              addProjectWorkspaceRoot(sharedRoot);
            }
            for (const rejectedRoot of cachedOutcome.rejectedRoots) {
              projectRejectedRoots.push(rejectedRoot);
            }
            if (cachedOutcome.incomplete) {
              markIncomplete();
            }
          } else {
            const commonIncompleteBefore = currentProjectIncomplete;
            currentProjectIncomplete = false;
            const commonRoots: Array<string> = [];
            const commonRejectedRoots: Array<string> = [];
            const recordCommonRoot = Effect.fnUntraced(function* (dir: string) {
              const resolved = yield* addProjectWorkspaceRootWithPhysical(dir);
              commonRoots.push(resolved);
            });
            // R61: Only include a main checkout root established by Git metadata or the known
            // starting checkout — never assume `dirname(commonGitDir)` is a checkout just because
            // `basename(commonGitDir) === ".git"` (e.g. `git init --separate-git-dir /srv/x/.git`).
            if (!isLinkedWorktree) {
              commonRoots.push(physicalWorkspaceRoot);
            } else {
              const configBudgetMs = yield* remainingDiscoveryBudgetMs;
              if (configBudgetMs <= 0) {
                markIncomplete();
              } else {
                const configResult = yield* readBoundedGitFile(
                  path.join(commonGitDir, "config"),
                  isWindows,
                  configBudgetMs,
                );
                if (configResult.kind === "failed" || configResult.kind === "timedOut") {
                  markIncomplete();
                } else if (configResult.kind === "ok" && configResult.content.trim().length > 0) {
                  // R63: When `extensions.worktreeConfig` is enabled, Git also reads the main
                  // worktree's `<commonGitDir>/config.worktree`, which can move `core.bare` or
                  // `core.worktree` out of `config`.
                  let effectiveConfig = configResult.content;
                  let worktreeConfigReadable = true;
                  if (hasWorktreeConfigExtension(configResult.content)) {
                    const wtCfgBudgetMs = yield* remainingDiscoveryBudgetMs;
                    if (wtCfgBudgetMs <= 0) {
                      markIncomplete();
                      worktreeConfigReadable = false;
                    } else {
                      // R65: Stat `config.worktree` before reading so non-regular targets (e.g.
                      // `/dev/null` char devices, FIFOs, dirs) and non-NotFound errors mark
                      // discovery incomplete instead of looking like an absent/empty file.
                      const wtCfgPath = path.join(commonGitDir, "config.worktree");
                      const wtStatOutcome = yield* fileSystem.stat(wtCfgPath).pipe(
                        Effect.map((info) => ({ kind: "ok" as const, info })),
                        Effect.timeoutOption(`${wtCfgBudgetMs} millis`),
                        Effect.map((maybe) =>
                          Option.isSome(maybe)
                            ? maybe.value
                            : ({ kind: "error" as const } as const),
                        ),
                        Effect.catch((error) =>
                          Effect.succeed(
                            isNotFoundError(error)
                              ? ({ kind: "notFound" as const } as const)
                              : ({ kind: "error" as const } as const),
                          ),
                        ),
                      );
                      if (wtStatOutcome.kind === "error") {
                        markIncomplete();
                        worktreeConfigReadable = false;
                      } else if (wtStatOutcome.kind === "ok") {
                        if (wtStatOutcome.info.type !== "File") {
                          markIncomplete();
                          worktreeConfigReadable = false;
                        } else {
                          const readBudgetMs = yield* remainingDiscoveryBudgetMs;
                          if (readBudgetMs <= 0) {
                            markIncomplete();
                            worktreeConfigReadable = false;
                          } else {
                            const wtCfgResult = yield* readBoundedGitFile(
                              wtCfgPath,
                              isWindows,
                              readBudgetMs,
                            );
                            if (
                              wtCfgResult.kind !== "ok" ||
                              (wtCfgResult.content.length === 0 && wtStatOutcome.info.size > 0n)
                            ) {
                              markIncomplete();
                              worktreeConfigReadable = false;
                            } else if (wtCfgResult.content.trim().length > 0) {
                              effectiveConfig = `${configResult.content}\n${wtCfgResult.content}`;
                            }
                          }
                        }
                      }
                    }
                  }
                  if (worktreeConfigReadable && !isBareGitConfig(effectiveConfig)) {
                    const coreWorktree = parseCoreWorktreeFromGitConfig(effectiveConfig);
                    if (coreWorktree !== null) {
                      // R65: Resolve `core.worktree` physically without lexical `..` folding across symlinks.
                      const rawCandidateMain = path.isAbsolute(coreWorktree)
                        ? coreWorktree
                        : `${commonGitDir}${path.sep}${coreWorktree}`;
                      const candidateMain = yield* withDiscoveryBudget(
                        resolvePhysicalDirectoryPath(rawCandidateMain, isWindows).pipe(
                          Effect.provideService(FileSystem.FileSystem, fileSystem),
                          Effect.provideService(Path.Path, path),
                        ),
                        undefined,
                      );
                      if (candidateMain !== undefined) {
                        const mainDotGit = path.join(candidateMain, ".git");
                        const mainDotGitStat = yield* withDiscoveryBudget(
                          fileSystem.stat(mainDotGit),
                          undefined,
                        );
                        if (mainDotGitStat?.type === "Directory") {
                          const mainReal = yield* beforeDiscoveryDeadline(
                            fileSystem.realPath(mainDotGit),
                          );
                          if (mainReal === undefined) {
                            markIncomplete();
                          } else if (
                            (isWindows ? mainReal.toLowerCase() : mainReal) === commonKey
                          ) {
                            yield* recordCommonRoot(candidateMain);
                          }
                        } else if (mainDotGitStat?.type === "File") {
                          const mainGitfile = yield* readBoundedGitFile(
                            mainDotGit,
                            isWindows,
                            yield* remainingDiscoveryBudgetMs,
                          );
                          if (mainGitfile.kind !== "ok") {
                            markIncomplete();
                          } else {
                            const mainTargetRaw = parseGitfileTarget(mainGitfile.content);
                            const mainTarget =
                              mainTargetRaw === undefined
                                ? undefined
                                : yield* resolvePhysicalGitDir(candidateMain, mainTargetRaw);
                            if (mainTarget === undefined) {
                              markIncomplete();
                            } else if (
                              (isWindows ? mainTarget.toLowerCase() : mainTarget) === commonKey
                            ) {
                              yield* recordCommonRoot(candidateMain);
                            }
                          }
                        }
                      }
                    } else if (
                      path.basename(commonGitDir) === ".git" &&
                      path.basename(canonicalCommon) === ".git"
                    ) {
                      const candidateMain = path.dirname(canonicalCommon);
                      const candidateDotGit = path.join(candidateMain, ".git");
                      const [mainStat, mainDotGitStat] = yield* Effect.all([
                        withDiscoveryBudget(fileSystem.stat(candidateMain), undefined),
                        withDiscoveryBudget(fileSystem.stat(candidateDotGit), undefined),
                      ]);
                      if (mainStat?.type === "Directory" && mainDotGitStat?.type === "Directory") {
                        const mainDotGitReal = yield* withDiscoveryBudget(
                          fileSystem.realPath(candidateDotGit),
                          undefined,
                        );
                        if (mainDotGitReal === undefined) {
                          markIncomplete();
                        } else if (
                          (isWindows ? mainDotGitReal.toLowerCase() : mainDotGitReal) === commonKey
                        ) {
                          yield* recordCommonRoot(candidateMain);
                        }
                      }
                    }
                  }
                }
              }
            }
            if (remainingWorktreeBudget > 0) {
              if ((yield* remainingDiscoveryBudgetMs) <= 0) {
                markIncomplete();
              } else {
                const worktreesMetaDir = path.join(commonGitDir, "worktrees");
                const entries = yield* withDiscoveryBudget(
                  fileSystem.readDirectory(worktreesMetaDir),
                  [] as ReadonlyArray<string>,
                );
                const slice = entries.slice(0, remainingWorktreeBudget);
                if (entries.length > slice.length) {
                  markIncomplete();
                }
                remainingWorktreeBudget = Math.max(0, remainingWorktreeBudget - slice.length);
                // R48 + R51 + R52 + R53 + R60 + R61: Read linked-worktree gitdir pointers with
                // bounded concurrency and a scan-wide deadline; distinguish positively rejected
                // backlinks (never retained on partial failure) from timeouts/errors.
                const resolvedOutcomes = yield* Effect.forEach(
                  slice,
                  (entry) =>
                    Effect.gen(function* () {
                      const budgetMs = yield* remainingDiscoveryBudgetMs;
                      if (budgetMs <= 0) {
                        return { kind: "inconclusive" as const };
                      }
                      const entryDir = path.join(worktreesMetaDir, entry);
                      const gitdirResult = yield* readBoundedGitFile(
                        path.join(entryDir, "gitdir"),
                        isWindows,
                        budgetMs,
                      );
                      if (gitdirResult.kind !== "ok") {
                        return { kind: "inconclusive" as const };
                      }
                      const targetDotGit = stripGitMetadataTrailingNewlines(gitdirResult.content);
                      if (targetDotGit.length === 0) return { kind: "inconclusive" as const };
                      // R66 + R67: Resolve worktree `gitdir` pointer physically; never treat a
                      // missing/broken intermediate as a valid live worktree, and confirm clean
                      // ENOENT before rejecting a missing path.
                      const resolvedPointer = yield* beforeDiscoveryDeadline(
                        resolveGitFilePointer(entryDir, targetDotGit, isWindows).pipe(
                          Effect.provideService(FileSystem.FileSystem, fileSystem),
                          Effect.provideService(Path.Path, path),
                        ),
                      );
                      if (resolvedPointer === undefined) {
                        return { kind: "inconclusive" as const };
                      }
                      if (resolvedPointer.kind === "missing") {
                        const missingBudgetMs = yield* remainingDiscoveryBudgetMs;
                        if (missingBudgetMs <= 0) {
                          return { kind: "inconclusive" as const };
                        }
                        const cleanNotFound = yield* fileSystem
                          .stat(resolvedPointer.lexicalFilePath)
                          .pipe(
                            Effect.as(false),
                            Effect.timeoutOption(`${missingBudgetMs} millis`),
                            Effect.map((maybe) => (Option.isSome(maybe) ? maybe.value : false)),
                            Effect.catch((error) => Effect.succeed(isNotFoundError(error))),
                          );
                        if (!cleanNotFound) {
                          return { kind: "inconclusive" as const };
                        }
                        return {
                          kind: "rejected" as const,
                          root: resolvedPointer.lexicalParentDir,
                        };
                      }
                      const resolvedDotGit = resolvedPointer.filePath;
                      const linkedRoot = resolvedPointer.parentDir;
                      const backlinkBudgetMs = yield* remainingDiscoveryBudgetMs;
                      if (backlinkBudgetMs <= 0) {
                        return { kind: "inconclusive" as const };
                      }
                      const statOutcome = yield* fileSystem.stat(resolvedDotGit).pipe(
                        Effect.map((info) => ({ kind: "ok" as const, info })),
                        Effect.timeoutOption(`${backlinkBudgetMs} millis`),
                        Effect.map((maybe) =>
                          Option.isSome(maybe)
                            ? maybe.value
                            : ({ kind: "error" as const } as const),
                        ),
                        Effect.catch((error) =>
                          Effect.succeed(
                            isNotFoundError(error)
                              ? ({ kind: "notFound" as const } as const)
                              : ({ kind: "error" as const } as const),
                          ),
                        ),
                      );
                      if (statOutcome.kind === "error") {
                        return { kind: "inconclusive" as const };
                      }
                      if (statOutcome.kind === "notFound" || statOutcome.info.type !== "File") {
                        return { kind: "rejected" as const, root: linkedRoot };
                      }
                      const backlinkResult = yield* readBoundedGitFile(
                        resolvedDotGit,
                        isWindows,
                        yield* remainingDiscoveryBudgetMs,
                      );
                      if (backlinkResult.kind !== "ok") {
                        return { kind: "inconclusive" as const };
                      }
                      const backlinkTarget = parseGitfileTarget(backlinkResult.content);
                      if (backlinkTarget === undefined) {
                        return { kind: "rejected" as const, root: linkedRoot };
                      }
                      const [canonicalEntry, canonicalBacklink] = yield* Effect.all([
                        beforeDiscoveryDeadline(fileSystem.realPath(entryDir)),
                        resolvePhysicalGitDir(linkedRoot, backlinkTarget),
                      ]);
                      if (canonicalEntry === undefined || canonicalBacklink === undefined) {
                        return { kind: "inconclusive" as const };
                      }
                      const normEntry = isWindows ? canonicalEntry.toLowerCase() : canonicalEntry;
                      const normBacklink = isWindows
                        ? canonicalBacklink.toLowerCase()
                        : canonicalBacklink;
                      if (normEntry !== normBacklink) {
                        return { kind: "rejected" as const, root: linkedRoot };
                      }
                      return { kind: "accepted" as const, root: linkedRoot };
                    }),
                  { concurrency: 8 },
                );
                for (const outcome of resolvedOutcomes) {
                  if (outcome.kind === "inconclusive") {
                    markIncomplete();
                  } else if (outcome.kind === "accepted") {
                    yield* recordCommonRoot(outcome.root);
                  } else if (outcome.kind === "rejected") {
                    commonRejectedRoots.push(outcome.root);
                    projectRejectedRoots.push(outcome.root);
                    // R62: Bound `realPath` on rejected roots with the remaining scan budget so
                    // slow mounts cannot exceed the discovery deadline, while not falsely marking
                    // ENOENT on deleted worktrees as incomplete.
                    const rejectedBudgetMs = yield* remainingDiscoveryBudgetMs;
                    if (rejectedBudgetMs <= 0) {
                      markIncomplete();
                    } else {
                      const realRejectedOutcome = yield* fileSystem.realPath(outcome.root).pipe(
                        Effect.map((value) => ({ kind: "ok" as const, value })),
                        Effect.timeoutOption(`${rejectedBudgetMs} millis`),
                        Effect.map((maybe) =>
                          Option.isSome(maybe)
                            ? maybe.value
                            : ({ kind: "timedOut" as const } as const),
                        ),
                        Effect.orElseSucceed(() => ({ kind: "error" as const }) as const),
                      );
                      if (realRejectedOutcome.kind === "timedOut") {
                        markIncomplete();
                      } else if (
                        realRejectedOutcome.kind === "ok" &&
                        realRejectedOutcome.value !== outcome.root
                      ) {
                        commonRejectedRoots.push(realRejectedOutcome.value);
                        projectRejectedRoots.push(realRejectedOutcome.value);
                      }
                    }
                  }
                }
              }
            } else if ((yield* remainingDiscoveryBudgetMs) <= 0) {
              markIncomplete();
            } else {
              const worktreesMetaDir = path.join(commonGitDir, "worktrees");
              const entries = yield* withDiscoveryBudget(
                fileSystem.readDirectory(worktreesMetaDir),
                [] as ReadonlyArray<string>,
              );
              if (entries.length > 0) {
                markIncomplete();
              }
            }
            const commonIncomplete = currentProjectIncomplete;
            commonGitDirOutcomes.set(commonKey, {
              roots: commonRoots,
              rejectedRoots: commonRejectedRoots,
              incomplete: commonIncomplete,
            });
            currentProjectIncomplete = commonIncompleteBefore || commonIncomplete;
          }
        }
      }
      const projectExtraDirs: Array<{ readonly dir: string }> = [];
      const seenProjectDirs = new Set<string>();
      for (const root of projectWorkspaceRoots) {
        const profileDir = resolveClaudeProfileDir({
          homePath: claudeHomePath,
          environment: instance.environment,
          cwd: root,
          fallbackHome: instanceHome,
          platform,
          path,
        });
        const projectsDir = path.resolve(profileDir, "projects");
        const key = isWindows ? projectsDir.toLowerCase() : projectsDir;
        if (!seenProjectDirs.has(key)) {
          seenProjectDirs.add(key);
          projectExtraDirs.push({ dir: projectsDir });
        }
        if (seen.has(key)) continue;
        seen.add(key);
        expanded.push({ dir: projectsDir });
      }
      // R65: Record every positively verified project dir at `scanGeneration` across BOTH complete
      // and incomplete scans so an older concurrent scan's rejection cannot prune a newly verified root.
      recordVerifiedClaudeProjectDirs(
        instanceCacheKey,
        projectKey,
        projectExtraDirs,
        scanGeneration,
        isWindows,
      );
      // R62 + R63 + R64 + R65: Compute rejected dir keys and prune positively rejected roots out of
      // `cachedByProject` on BOTH complete and incomplete scans (fenced by newer complete evidence
      // AND newer per-root verifications for this project) so a later list failure never resurrects them.
      const rejectedDirKeys = new Set<string>();
      for (const rejectedRoot of projectRejectedRoots) {
        const rejectedProfile = resolveClaudeProfileDir({
          homePath: claudeHomePath,
          environment: instance.environment,
          cwd: rejectedRoot,
          fallbackHome: instanceHome,
          platform,
          path,
        });
        const rejectedProjectsDir = path.resolve(rejectedProfile, "projects");
        rejectedDirKeys.add(isWindows ? rejectedProjectsDir.toLowerCase() : rejectedProjectsDir);
      }
      if (rejectedDirKeys.size > 0) {
        pruneClaudeProjectRejectedDirs(
          instanceCacheKey,
          cachedByProject,
          projectKey,
          rejectedDirKeys,
          scanGeneration,
          isWindows,
        );
        // R67: If any rejection from this older scan was already superseded by a newer scan's
        // positive verification, downgrade this scan to incomplete so it merges protected cached
        // roots into its response and never caches an undercount as settled.
        for (const rejectedKey of rejectedDirKeys) {
          if (
            isRejectionSupersededByNewerVerification(
              instanceCacheKey,
              projectKey,
              rejectedKey,
              scanGeneration,
            )
          ) {
            markIncomplete();
            break;
          }
        }
      }
      if (currentProjectIncomplete) {
        const existingRecord = cachedByProject.get(projectKey);
        const retainedDirs =
          existingRecord?.dirs?.filter((knownEntry) => {
            const key = isWindows ? knownEntry.dir.toLowerCase() : knownEntry.dir;
            return (
              !rejectedDirKeys.has(key) ||
              isRejectionSupersededByNewerVerification(
                instanceCacheKey,
                projectKey,
                key,
                scanGeneration,
              )
            );
          }) ?? [];
        for (const knownEntry of retainedDirs) {
          const key = isWindows ? knownEntry.dir.toLowerCase() : knownEntry.dir;
          if (seen.has(key)) continue;
          seen.add(key);
          expanded.push(knownEntry);
        }
        // R67: Persist positively discovered roots from an incomplete scan into `cachedByProject`
        // (preserving existing complete generation without overwriting newer listings or tombstones)
        // so a subsequent `projectStore.list()` failure never forgets newly discovered roots.
        if (
          projectExtraDirs.length > 0 &&
          latestListGeneration() <= scanGeneration &&
          (existingRecord === undefined ||
            (existingRecord.dirs !== null && existingRecord.generation <= scanGeneration))
        ) {
          const mergedSeen = new Set<string>();
          const mergedDirs: Array<{ readonly dir: string }> = [];
          for (const entry of [...projectExtraDirs, ...retainedDirs]) {
            const key = isWindows ? entry.dir.toLowerCase() : entry.dir;
            if (mergedSeen.has(key)) continue;
            mergedSeen.add(key);
            mergedDirs.push(entry);
          }
          cachedByProject.set(projectKey, {
            dirs: mergedDirs,
            generation: existingRecord?.generation ?? 0,
          });
        }
      } else {
        setClaudeProjectExpansion(
          instanceCacheKey,
          cachedByProject,
          projectKey,
          projectExtraDirs,
          scanGeneration,
          isWindows,
        );
      }
    }
    for (const [cachedProjectKey, cachedRecord] of Array.from(cachedByProject)) {
      if (!activeProjectKeys.has(cachedProjectKey) && cachedRecord.generation <= scanGeneration) {
        setClaudeProjectExpansion(
          instanceCacheKey,
          cachedByProject,
          cachedProjectKey,
          null,
          scanGeneration,
          isWindows,
        );
      }
    }
    if (latestListGeneration() > scanGeneration) return retainedExpansion();
    return { dirs: expanded, incomplete: discoveryIncomplete } as const;
  });

  // Enabled instances nobody has answered for yet. Finding a transcript folder only resolves paths.
  const accessRequests = Effect.fn("UsageService.accessRequests")(function* (
    settings: ServerSettingsValue,
  ) {
    const discoveryDeadlineAtMs =
      (yield* Clock.currentTimeMillis) + USAGE_GIT_DISCOVERY_DEADLINE_MS;
    const requests: Array<UsageAccessRequest> = [];
    for (const driver of BUILT_IN_USAGE_DRIVERS) {
      const reader = driver.usage;
      if (reader === undefined) continue;
      for (const instance of yield* usageInstances(driver, settings, "unasked")) {
        const paths =
          reader.kind === "transcripts"
            ? (yield* resolveUsageReaderDirectories(driver, reader, instance, {
                awaitRefresh: false,
                discoveryDeadlineAtMs,
              })).dirs.flatMap((entry) => (entry.refreshing ? [] : [entry.dir]))
            : [];
        requests.push({
          instanceId: instance.instanceId,
          driver: driver.driverKind,
          provider: reader.provider,
          paths,
        });
      }
    }
    return requests;
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const discoveryDeadlineAtMs =
      (yield* Clock.currentTimeMillis) + USAGE_GIT_DISCOVERY_DEADLINE_MS;
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const incompleteProviders = new Set<UsageProviderKind>();
    const seen = new Set<string>();
    const sources = yield* Effect.forEach(transcriptReaders, ({ driver, reader }) =>
      Effect.gen(function* () {
        const results = yield* Effect.forEach(yield* usageInstances(driver, settings), (instance) =>
          resolveUsageReaderDirectories(driver, reader, instance, {
            awaitRefresh,
            discoveryDeadlineAtMs,
          }),
        );
        if (results.some((result) => result.incomplete)) {
          incompleteProviders.add(reader.provider);
        }
        return {
          provider: reader.provider,
          format: reader.format,
          directories: results.flatMap((result) => result.dirs),
        };
      }),
    );
    // The retired ACP driver still has transcripts on disk. Honor existing usage grants.
    const grokDirectories = yield* Effect.forEach(
      Object.values(settings.providerInstances).filter(
        (instance) =>
          instance.driver === "grok" &&
          instance.usageAccess === "allowed" &&
          grokInstanceEnabled(instance),
      ),
      (instance) =>
        Effect.gen(function* () {
          const environment = yield* mergeProviderInstanceEnvironment(
            instance.environment?.filter(({ name }) => name.toUpperCase() === "GROK_HOME"),
            hostEnvironment,
          );
          const home = yield* HostProcess.HomeDirectory;
          return {
            dir: path.resolve(
              expandHomePath(environment.GROK_HOME?.trim() || path.join(home, ".grok"), home),
              "sessions",
            ),
            fileName: "updates.jsonl",
          };
        }),
    );
    sources.push({ provider: "grok", format: grokUsageFormat, directories: grokDirectories });
    for (const { provider, format, directories } of sources) {
      for (const { dir: directory, fileName, refreshing } of directories) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* fileSystem
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const needsHistoryCheck =
          previous?.dir === dir &&
          previous.volumeId !== "" &&
          currentVolumeId !== "" &&
          previous.volumeId !== currentVolumeId;
        const hasRetainedHistory =
          needsHistoryCheck &&
          fileCache
            .entries()
            .some(
              ([filePath, entry]) =>
                entry.provider === provider &&
                entry.mtimeMs >= retentionCutoffMs &&
                (entry.records.length + entry.tailRecords.length > 0 ||
                  entry.malformedRecords.length > 0) &&
                isWithinDirectory(filePath, dir),
            );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        if (previous?.dir !== dir || previous.volumeId !== volumeId) {
          sourceCache.set(sourceKey, { dir, volumeId });
          cacheDirty = true;
        }
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending, incompleteProviders };
  });

  let scanCacheLoaded = false;
  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      let document = yield* readDocument(scanCachePath);
      const current = document !== null;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        document = yield* readDocument(path.join(config.stateDir, fileName));
        cacheDirty = document !== null;
      }
      if (document === null) {
        scanCacheLoaded = true;
        return;
      }
      const decoded = decodeScanCache(document, transcriptFormats);
      for (const [path, entry] of decoded) setFileCache(path, entry);
      if (current && !cacheDirty) persistedFileCacheVersion = fileCacheVersion;
      scanCacheLoaded = true;
      const saved = (document as { readonly files?: unknown }).files;
      const complete =
        typeof saved === "object" && saved !== null && Object.keys(saved).length === decoded.size;
      const sources = decodeCachedSources(document);
      if (Option.isSome(sources)) {
        for (const [key, source] of Object.entries(sources.value.sources))
          sourceCache.set(key, source);
        // Coverage describes the saved files, so it needs every one, in this version's format.
        if (current && complete && fileCache.size > 0) {
          for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
            coveredSince.set(key, since);
        }
      }
    }),
  );

  interface PersistedSummaryEntry {
    readonly summary: UsageSummary;
    readonly ratesVersion: number;
    readonly fileCacheVersion: number;
    readonly fromDisk?: boolean;
  }

  const persistedSummaries = new Map<string, PersistedSummaryEntry>();
  let summaryCacheDirty = false;
  let scanCacheChangedSinceBoot = false;
  let persistedSummaryMeta: {
    readonly scanCacheSize: number;
    readonly scanCacheMtimeMs: number;
    readonly ratesCacheSize: number;
    readonly ratesCacheMtimeMs: number;
  } | null = null;

  const SAFE_USAGE_ENV_KEYS = new Set([
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "HOME",
    "USERPROFILE",
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "GROK_HOME",
    "OPENCODE_DATA_DIR",
    "XDG_DATA_HOME",
    "ANTIGRAVITY_DATA_DIR",
    "MUSE_HOME",
  ]);

  const persistedSummarySettings = (settings: ServerSettingsValue) => ({
    usageHistoryRetentionDays: settings.usageHistoryRetentionDays,
    usagePriceOverrides: settings.usagePriceOverrides,
    usageModelAliases: settings.usageModelAliases,
    providerInstances: Object.entries(settings.providerInstances)
      .map(([id, instance]) => {
        const instanceConfig =
          typeof instance.config === "object" && instance.config !== null
            ? (instance.config as Record<string, unknown>)
            : undefined;
        const normalizeEnvName = (name: string) =>
          hostPlatform === "win32" ? name.toUpperCase() : name;
        const safeEnvMap = new Map<string, string | null>();
        for (const variable of instance.environment ?? []) {
          const normalizedName = normalizeEnvName(variable.name);
          if (!SAFE_USAGE_ENV_KEYS.has(normalizedName)) continue;
          // Like mergeProviderInstanceEnvironment, an unresolved secret reference unsets the name.
          if (typeof variable.value !== "string") {
            safeEnvMap.set(normalizedName, null);
            continue;
          }
          const encodedValue = variable.sensitive
            ? `sha256:${hashCacheDiscriminator(variable.value)}`
            : variable.value;
          safeEnvMap.set(normalizedName, encodedValue);
        }
        const safeEnv = [...safeEnvMap.entries()].sort(([a], [b]) => a.localeCompare(b));
        const piSessionDir =
          instance.driver === "pi" && typeof instanceConfig?.["launchArgs"] === "string"
            ? (piLaunchSessionDir(instanceConfig["launchArgs"]) ?? null)
            : null;
        const cursorKeyVar =
          instance.driver === "cursor"
            ? instance.environment?.findLast(
                (variable) => normalizeEnvName(variable.name) === "CURSOR_API_KEY",
              )
            : undefined;
        const cursorKey = typeof cursorKeyVar?.value === "string" ? cursorKeyVar.value.trim() : "";
        // An unresolved secret unsets the name instead of inheriting it, so it needs its own key.
        const cursorAccountDiscriminator =
          cursorKeyVar !== undefined && typeof cursorKeyVar.value !== "string"
            ? "unresolved"
            : cursorKey.length > 0
              ? `sha256:${hashCacheDiscriminator(cursorKey)}`
              : null;
        return [
          id,
          instance.driver,
          instance.driver === "grok"
            ? grokInstanceEnabled(instance)
            : resolveProviderInstanceEnabled(instance),
          instance.usageAccess ?? null,
          typeof instanceConfig?.["setupMode"] === "string" ? instanceConfig["setupMode"] : null,
          typeof instanceConfig?.["homePath"] === "string" ? instanceConfig["homePath"] : null,
          typeof instanceConfig?.["binaryPath"] === "string" ? instanceConfig["binaryPath"] : null,
          piSessionDir,
          cursorAccountDiscriminator,
          safeEnv,
        ] as const;
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  });

  const persistedSummaryKey = (input: UsageSummaryInput, settings: ServerSettingsValue) =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.modelFilter ?? null,
      persistedSummarySettings(settings),
    ]);

  const rememberPersistedSummary = (
    key: string,
    summary: UsageSummary,
    entryRatesVersion: number,
    entryFileCacheVersion: number,
  ) => {
    if (persistedSummaries.has(key)) persistedSummaries.delete(key);
    persistedSummaries.set(key, {
      summary,
      ratesVersion: entryRatesVersion,
      fileCacheVersion: entryFileCacheVersion,
    });
    if (persistedSummaries.size > PERSISTED_SUMMARY_LIMIT) {
      const oldest = persistedSummaries.keys().next().value;
      if (oldest !== undefined) persistedSummaries.delete(oldest);
    }
    summaryCacheDirty = true;
  };

  const ensurePersistedSummariesLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const raw = yield* fileSystem.readFileString(summaryCachePath);
      const saved = yield* decodePersistedSummaryCache(raw);
      if (saved.contractVersion !== USAGE_CONTRACT_VERSION) return;
      const [scanStat, ratesStat] = yield* Effect.all([
        statFingerprint(scanCachePath),
        statFingerprint(ratesCachePath),
      ]);
      // Drop stale disk snapshots on load so a later flush can never re-stamp them as valid.
      if (
        scanStat.size === 0 ||
        scanStat.size !== saved.scanCacheSize ||
        scanStat.mtimeMs !== saved.scanCacheMtimeMs ||
        ratesStat.size !== saved.ratesCacheSize ||
        ratesStat.mtimeMs !== saved.ratesCacheMtimeMs
      ) {
        return;
      }
      persistedSummaryMeta = {
        scanCacheSize: saved.scanCacheSize,
        scanCacheMtimeMs: saved.scanCacheMtimeMs,
        ratesCacheSize: saved.ratesCacheSize,
        ratesCacheMtimeMs: saved.ratesCacheMtimeMs,
      };
      for (const entry of saved.entries) {
        if (!persistedSummaries.has(entry.key)) {
          persistedSummaries.set(entry.key, {
            summary: entry.summary,
            ratesVersion: -1,
            fileCacheVersion: -1,
            fromDisk: true,
          });
        }
      }
    }).pipe(Effect.ignoreCause),
  );

  const writeScanCache = makeScanCacheWriter();
  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // The saved cache supersedes older versions. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    const tempPrefixes = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map(
      (fileName) => `${fileName}.`,
    );
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (cacheDirty) {
      cacheDirty = false;
      const snapshotFileCacheVersion = fileCacheVersion;
      yield* Effect.sync(() =>
        writeScanCache(fileCache, {
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      ).pipe(
        Effect.flatMap((contents) => writeCacheFile(scanCachePath, contents)),
        Effect.tap(() =>
          Effect.sync(() => {
            persistedFileCacheVersion = snapshotFileCacheVersion;
          }),
        ),
        Effect.andThen(
          Effect.suspend(() => {
            if (supersededFilesRemoved) return Effect.void;
            supersededFilesRemoved = true;
            return removeSupersededCacheFiles;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
          }),
        ),
      );
    }
    if (
      summaryCacheDirty &&
      persistedSummaries.size > 0 &&
      !cacheDirty &&
      persistedFileCacheVersion === fileCacheVersion &&
      persistedRatesVersion === ratesVersion
    ) {
      const [scanStat, ratesStat] = yield* Effect.all([
        statFingerprint(scanCachePath),
        statFingerprint(ratesCachePath),
      ]);
      // Keep summaryCacheDirty set if the scan cache snapshot is not on disk yet or drifted from
      // in-memory state, so the next flush writes both together.
      if (
        !cacheDirty &&
        persistedFileCacheVersion === fileCacheVersion &&
        persistedRatesVersion === ratesVersion &&
        scanStat.size > 0
      ) {
        summaryCacheDirty = false;
        const matchingEntries: Array<{ readonly key: string; readonly summary: UsageSummary }> = [];
        for (const [key, entry] of persistedSummaries) {
          const matches = entry.fromDisk
            ? !ratesFileUpdatedSinceBoot && !scanCacheChangedSinceBoot
            : entry.ratesVersion === ratesVersion && entry.fileCacheVersion === fileCacheVersion;
          if (matches) {
            matchingEntries.push({ key, summary: entry.summary });
          } else {
            persistedSummaries.delete(key);
          }
        }
        if (matchingEntries.length > 0) {
          const payload = {
            version: 1 as const,
            contractVersion: USAGE_CONTRACT_VERSION,
            scanCacheSize: scanStat.size,
            scanCacheMtimeMs: scanStat.mtimeMs,
            ratesCacheSize: ratesStat.size,
            ratesCacheMtimeMs: ratesStat.mtimeMs,
            entries: matchingEntries,
          };
          yield* encodePersistedSummaryCache(payload).pipe(
            Effect.flatMap((contents) => writeCacheFile(summaryCachePath, contents)),
            Effect.catchCause(() =>
              Effect.sync(() => {
                summaryCacheDirty = true;
              }),
            ),
          );
        }
      }
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  let persistDebounceFiber: Fiber.Fiber<void> | undefined;
  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const trackPersist = (effect: Effect.Effect<void>) =>
    Effect.forkDetach(effect).pipe(
      Effect.map((fiber) => {
        pendingPersists.add(fiber);
        fiber.addObserver(() => pendingPersists.delete(fiber));
        return fiber;
      }),
    );
  const schedulePersist = Effect.suspend(() => {
    if ((!cacheDirty && !summaryCacheDirty) || persistDebounceFiber !== undefined)
      return Effect.void;
    return Effect.forkDetach(
      Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            persistDebounceFiber = undefined;
          }),
        ),
        Effect.andThen(trackPersist(persistCaches)),
        Effect.asVoid,
      ),
    ).pipe(
      Effect.map((fiber) => {
        persistDebounceFiber = fiber;
      }),
    );
  });
  const awaitPersisted = Effect.suspend(() => {
    const waiting = persistDebounceFiber;
    persistDebounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          cacheDirty || summaryCacheDirty
            ? trackPersist(persistCaches).pipe(Effect.flatMap(Fiber.await))
            : Effect.void,
        ),
      ),
      Effect.andThen(
        Effect.forEach(
          scanReaders,
          ({ reader }) =>
            reader.awaitPersisted === undefined
              ? Effect.void
              : reader.awaitPersisted(config.stateDir).pipe(Effect.provideContext(readerContext)),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.asVoid,
    );
  });
  yield* Effect.addFinalizer(() => awaitPersisted);

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly cached?: CachedFile;
    readonly failed?: true;
    readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
  }> {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
        cached,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined && cached.provider === provider && size > cached.size
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() => readTranscriptRecords(filePath, format, resumeFrom));
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : [],
        failed: true,
      };

    const identity = (record: UsageRecord) =>
      encodeUsageRecordKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: parsed.position,
        },
        replaces: cached,
      },
    };
  });

  interface ScannedFile {
    readonly path: string;
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly cached?: CachedFile;
  }

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files: readonly ScannedFile[] | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    fromMemory: boolean,
  ) {
    const { provider, format, dir, volumeId, physicalSourceId, fileName } = source;
    const identity = {
      provider,
      dir,
      volumeId,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const exists = yield* fileSystem
      .exists(dir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      cover(source, windowStartMs);
      recordFullScan(source, windowStartMs, yield* Clock.currentTimeMillis);
      return { ...identity, files: null } satisfies ScannedDir;
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { ...identity, files: [] } satisfies ScannedDir;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
    );
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles: ScannedFile[] = read.map(
      ({ path, records, malformedRecords, cached, update }) => {
        if (update === undefined) {
          return cached === undefined
            ? { path, records, malformedRecords }
            : { path, records, malformedRecords, cached };
        }
        // A scan of another window may have cached its own read of this file
        // meanwhile. Then keep whichever read saw the later file, so a slower
        // scan never replaces newer usage with older.
        const current = fileCache.get(path);
        if (
          current === update.replaces ||
          current === undefined ||
          isLaterRead(update.entry, current)
        ) {
          const stored: CachedFile = {
            ...update.entry,
            records: correctedBatch(update.entry.records),
            tailRecords: correctedBatch(update.entry.tailRecords),
          };
          setFileCache(path, stored);
          cacheDirty = true;
          return { path, records, malformedRecords, cached: stored };
        }
        return { path, records, malformedRecords };
      },
    );
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && deleteFileCache(originalPath)) cacheDirty = true;
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    if (unread === 0) {
      cover(source, windowStartMs);
      recordFullScan(source, windowStartMs, yield* Clock.currentTimeMillis);
    }
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    transcriptsFromMemory: boolean,
    scansFromMemory: boolean,
    startedAtMs: number,
    maxStaleMs: number | undefined,
  ) {
    let oldestReusedScanAtMs = startedAtMs;
    const scanReadersCouldReuse =
      !scansFromMemory &&
      maxStaleMs !== undefined &&
      maxStaleMs > 0 &&
      lastScanReaderFreshAtMs > 0 &&
      startedAtMs - lastScanReaderFreshAtMs <= maxStaleMs;
    if (scanReadersCouldReuse && lastScanReaderFreshAtMs < oldestReusedScanAtMs) {
      oldestReusedScanAtMs = lastScanReaderFreshAtMs;
    }

    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({
              instances,
              settings,
              windowStartMs,
              retentionCutoffMs,
              awaitRefresh,
              fromMemory: scansFromMemory,
              ...(scanReadersCouldReuse && maxStaleMs !== undefined ? { maxStaleMs } : {}),
              stateDir: config.stateDir,
            }),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, ...source }) =>
              Effect.map(
                // A reader's own volumeId names a remote account, not a local directory.
                volumeId === undefined
                  ? Effect.all([
                      Effect.promise(() => readDirectoryVolumeId(source.dir)),
                      physicalSourceId(source.dir),
                    ])
                  : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
                ([resolved, sourceId]): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: [] })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                  ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
                }),
              ),
            ),
          ),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Scan independent transcript directories concurrently with bounded concurrency; Effect.forEach preserves order.
    const [transcripts, scanDirs] = yield* Effect.all(
      [
        Effect.forEach(
          dirs,
          (dir) => {
            const freshAt =
              !transcriptsFromMemory &&
              maxStaleMs !== undefined &&
              maxStaleMs > 0 &&
              !dirs.some(
                (other) =>
                  other.provider !== dir.provider &&
                  (isWithinDirectory(other.dir, dir.dir) || isWithinDirectory(dir.dir, other.dir)),
              )
                ? freshFullScanAtMs(dir, windowStartMs, startedAtMs, maxStaleMs)
                : undefined;
            if (freshAt !== undefined && freshAt < oldestReusedScanAtMs) {
              oldestReusedScanAtMs = freshAt;
            }
            return scanTranscriptDir(
              dir,
              windowStartMs,
              transcriptsFromMemory || freshAt !== undefined,
            );
          },
          { concurrency: TRANSCRIPT_DIR_CONCURRENCY },
        ),
        scans,
      ],
      { concurrency: "unbounded" },
    );
    const flattenedScanDirs = scanDirs.flat();
    if (
      !scansFromMemory &&
      !scanReadersCouldReuse &&
      !flattenedScanDirs.some(
        (source) =>
          source.refreshing === true || source.status === "partial" || source.status === "failed",
      )
    ) {
      lastScanReaderFreshAtMs = Math.max(lastScanReaderFreshAtMs, startedAtMs);
    }
    const scanned: readonly ScannedDir[] = [...transcripts, ...pending, ...flattenedScanDirs];
    return { scanned, effectiveScannedAtMs: oldestReusedScanAtMs };
  });

  const summaryCache = new Map<
    string,
    { readonly summary: UsageSummary; readonly scannedAtMs: number }
  >();

  const summaryCacheKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    ratesVer: number,
    cacheVer: number,
  ) =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      input.modelFilter ?? null,
      settings,
      ratesVer,
      cacheVer,
    ]);

  const rememberSummary = (key: string, summary: UsageSummary, scannedAtMs: number) => {
    if (summaryCache.has(key)) summaryCache.delete(key);
    summaryCache.set(key, { summary, scannedAtMs });
    if (summaryCache.size > SUMMARY_CACHE_CAPACITY) {
      const oldest = summaryCache.keys().next().value;
      if (oldest !== undefined) summaryCache.delete(oldest);
    }
  };

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }

    // On a restarted server before the large scan cache is parsed, answer a provisional daily
    // read straight from the persisted summary snapshot (validated against scan/rates cache stat)
    // and warm the raw caches in the background for the follow-up exact scan.
    if (provisional && input.resolution !== "hour" && !scanCacheLoaded) {
      yield* ensurePersistedSummariesLoaded;
      const saved = persistedSummaries.get(persistedSummaryKey(input, settings))?.summary;
      if (saved !== undefined && persistedSummaryMeta !== null) {
        const [scanStat, ratesStat] = yield* Effect.all([
          statFingerprint(scanCachePath),
          statFingerprint(ratesCachePath),
        ]);
        if (
          scanStat.size > 0 &&
          scanStat.size === persistedSummaryMeta.scanCacheSize &&
          scanStat.mtimeMs === persistedSummaryMeta.scanCacheMtimeMs &&
          ratesStat.size === persistedSummaryMeta.ratesCacheSize &&
          ratesStat.mtimeMs === persistedSummaryMeta.ratesCacheMtimeMs
        ) {
          const countedSources = new Set<string>();
          for (const bucket of saved.buckets) {
            countedSources.add(`${bucket.provider}\0${bucket.sourcePath ?? ""}`);
          }
          let markedRefreshing = false;
          const markedSources = saved.sources.map((source) => {
            const hasBuckets =
              countedSources.has(
                `${source.fingerprint.provider}\0${source.fingerprint.resolvedHomePath}`,
              ) || countedSources.has(`${source.fingerprint.provider}\0`);
            if (hasBuckets) {
              markedRefreshing = true;
              return { ...source, refreshing: true as const };
            }
            return source;
          });
          if (markedRefreshing) {
            yield* Effect.all([ensureScanCacheLoaded, loadSavedRates], { concurrency: 2 }).pipe(
              Effect.forkIn(serviceScope),
            );
            const finishedAtMs = yield* Clock.currentTimeMillis;
            // readAt stays the scan time: clients let the newest read win when two servers share a directory.
            return {
              summary: {
                ...saved,
                sources: markedSources,
                scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
              },
              fromMemory: true,
            };
          }
        }
      }
    }

    yield* ensureScanCacheLoaded;
    const maxStaleMs = provisional ? undefined : input.maxStaleMs;
    if (maxStaleMs !== undefined && maxStaleMs > 0) {
      yield* loadSavedRates;
      const cachedSummary = summaryCache.get(
        summaryCacheKey(input, settings, ratesVersion, fileCacheVersion),
      );
      if (cachedSummary !== undefined && startedAtMs - cachedSummary.scannedAtMs <= maxStaleMs) {
        return {
          summary: { ...cachedSummary.summary, scanDurationMs: 0 },
          fromMemory: false,
        };
      }
    }

    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;

    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const fromMemory =
        provisional &&
        resolved.dirs.length > 0 &&
        new Set(resolved.dirs.map((source) => source.dir)).size === resolved.dirs.length &&
        resolved.dirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
        );
      const [, collected] = yield* Effect.all(
        [
          provisional ? loadSavedRates : Effect.void,
          collectDirs(
            resolved,
            windowStartMs,
            settings,
            retentionCutoffMs,
            awaitRefresh,
            fromMemory,
            provisional,
            startedAtMs,
            maxStaleMs,
          ),
        ],
        { concurrency: 2 },
      );
      return {
        scannedDirs: collected.scanned,
        effectiveScannedAtMs: collected.effectiveScannedAtMs,
        fromMemory,
        incompleteProviders: resolved.incompleteProviders,
      };
    });
    const [{ scannedDirs, effectiveScannedAtMs, fromMemory, incompleteProviders }] =
      yield* Effect.all([collect, provisional ? Effect.void : loadSavedRates], { concurrency: 2 });

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];
    const isDaily = input.resolution !== "hour";

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };

    interface DirFileEntry extends ScannedFile {
      readonly preFiltered: boolean;
    }

    const filesByDir: DirFileEntry[][] = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles: ScannedFile[] = [...(files ?? [])];
      if (transcriptFormats.has(provider)) {
        const livePaths = new Set(retainedFiles.map((file) => file.path));
        const isRetained = withinDir(dir);
        for (const [filePath, entry] of fileCache) {
          if (
            entry.provider !== provider ||
            entry.mtimeMs < retainedSinceMs ||
            livePaths.has(filePath) ||
            !isRetained(filePath)
          )
            continue;
          retainedFiles.push({
            path: filePath,
            records:
              entry.tailRecords.length === 0
                ? entry.records
                : [...entry.records, ...entry.tailRecords],
            malformedRecords: entry.malformedRecords,
            cached: entry,
          });
        }
      }
      const kept: DirFileEntry[] = [];
      for (const file of retainedFiles) {
        if (isDaily && file.cached !== undefined) {
          const meta = getFileMeta(file.cached);
          if (
            !meta.hasDedupeKey &&
            (meta.maxTimestampMs < windowStartMs || meta.minTimestampMs > windowEndMs)
          ) {
            const malformed =
              file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
            if (malformed.length > 0) {
              kept.push({
                path: file.path,
                records: [],
                malformedRecords: malformed,
                preFiltered: true,
              });
            }
            continue;
          }
          if (isIsolatedCachedFile(file.cached)) {
            kept.push({ ...file, preFiltered: false });
            continue;
          }
        }
        // A keyed copy outside the window still claims its key, so a later copy is not counted.
        const records = file.records.filter(
          (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
        );
        const malformedRecords =
          file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
        if (records.length > 0 || malformedRecords.length > 0) {
          kept.push({ ...file, records, malformedRecords, preFiltered: true });
        }
      }
      return kept;
    });
    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    for (const { provider, dir, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const within = withinDir(dir);
      const saved = [...fileCache.keys()];
      const members = new Set(
        saved.filter(
          (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
        ),
      );
      if (members.size < 2) continue;
      const listed = new Set(walked);
      const target = [
        ...walked.filter((filePath) => members.has(filePath)),
        ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
      ];
      let next = 0;
      const ordered = saved.map((filePath) => (members.has(filePath) ? target[next++]! : filePath));
      if (ordered.every((filePath, index) => filePath === saved[index])) continue;
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      fileCacheVersion += 1;
      if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
      cacheDirty = true;
    }

    // Capture before resolveServiceTiers can yield to concurrent scans.
    let scanFileCacheVersion = fileCacheVersion;

    // Snapshot rates and pricing metadata together before resolveServiceTiers can yield to a concurrent refresh.
    const scanRates = rates;
    const scanRatesVersion = ratesVersion;
    const summaryPricing = pricing();
    const rateModelResolver = (provider: UsageProviderKind, model: string) =>
      providerRateModels.get(provider)?.(model);

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates: scanRates,
      priceOverrides,
      modelAliases,
      rateModel: rateModelResolver,
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });

    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          if (file.cached !== undefined && !getFileMeta(file.cached).hasUnresolvedTier) continue;
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    const replacedCachedEntries = new Map<CachedFile, CachedFile>();
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        const updated: CachedFile = { ...entry, records, tailRecords };
        setFileCache(filePath, updated);
        scanFileCacheVersion += 1;
        replacedCachedEntries.set(entry, updated);
        cacheDirty = true;
      }
    }

    const allFiles: DirFileEntry[] = [];
    const activeCachedFiles = new Map<DirFileEntry, CachedFile>();
    const seenCachedFiles = new Set<CachedFile>();
    const duplicateCachedFiles = new Set<CachedFile>();
    const externalCollisions = new Set<string>();
    let staleFileSnapshot = false;
    for (const [dirIndex, files] of filesByDir.entries()) {
      const dirProvider = scannedDirs[dirIndex]!.provider;
      const isTranscriptProvider = transcriptFormats.has(dirProvider);
      for (const file of files) {
        allFiles.push(file);
        const resolvedCached =
          file.cached === undefined
            ? undefined
            : (replacedCachedEntries.get(file.cached) ?? file.cached);
        const currentCached = fileCache.get(file.path);
        // If a concurrent scan replaced or removed this file in fileCache while yields ran,
        // treat this snapshot as uncached so dedupe keys collide safely and skip summary caching.
        const activeCached =
          resolvedCached !== undefined && currentCached === resolvedCached
            ? resolvedCached
            : undefined;
        if (activeCached !== undefined) {
          activeCachedFiles.set(file, activeCached);
          if (seenCachedFiles.has(activeCached)) duplicateCachedFiles.add(activeCached);
          else seenCachedFiles.add(activeCached);
        } else {
          const overwrittenBySameProvider =
            currentCached === undefined || currentCached.provider === dirProvider;
          if (
            (resolvedCached !== undefined && overwrittenBySameProvider) ||
            (isTranscriptProvider && file.records.length > 0 && overwrittenBySameProvider)
          ) {
            staleFileSnapshot = true;
          }
          for (const record of file.records) {
            if (record.dedupeKey !== null && dedupeKeyCounts.has(record.dedupeKey)) {
              externalCollisions.add(record.dedupeKey);
            }
          }
        }
      }
    }
    const crossFileSessions = sharedSessions(allFiles);

    const rollupContextKey = isDaily
      ? encodeUsageRecordKey([
          input.timeZone,
          scanRatesVersion,
          settings.usagePriceOverrides,
          settings.usageModelAliases,
          input.modelFilter ?? null,
        ])
      : "";
    const rollupDayFormatter = isDaily ? makeUsageDayFormatter(input.timeZone) : undefined;
    const getOrBuildRollup = (entry: CachedFile): PreAggregatedFileRollup => {
      let byContext = fileRollupCache.get(entry);
      const existing = byContext?.get(rollupContextKey);
      if (existing !== undefined) return existing;
      const rollup = preAggregateFileRecords(
        entry.records,
        {
          timeZone: input.timeZone,
          rates: scanRates,
          priceOverrides,
          modelAliases,
          rateModel: rateModelResolver,
          ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
        },
        rollupDayFormatter,
      );
      if (byContext === undefined) {
        byContext = new Map();
        fileRollupCache.set(entry, byContext);
      } else if (byContext.size >= FILE_ROLLUP_CONTEXT_LIMIT) {
        const oldestKey = byContext.keys().next().value;
        if (oldestKey !== undefined) byContext.delete(oldestKey);
      }
      byContext.set(rollupContextKey, rollup);
      return rollup;
    };

    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        physicalSourceId,
        files,
        status,
        message,
        refreshing,
        hostId: sourceHostId,
      },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      let malformedRecords = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      let counted = false;

      for (const file of filesByDir[index] ?? []) {
        const cached = activeCachedFiles.get(file);
        const canUseRollup =
          isDaily &&
          cached !== undefined &&
          isIsolatedCachedFile(cached) &&
          !duplicateCachedFiles.has(cached) &&
          (externalCollisions.size === 0 ||
            !getFileMeta(cached).uniqueDedupeKeys.some((key) => externalCollisions.has(key))) &&
          !(
            sharedSessionProviders.has(provider) &&
            getFileMeta(cached).sessionIds.some((id) => crossFileSessions.has(id))
          );

        if (canUseRollup) {
          const rollup = getOrBuildRollup(cached);
          const malformedInWindow = file.preFiltered
            ? file.malformedRecords.length
            : file.malformedRecords.length === 0
              ? 0
              : file.malformedRecords.filter(inWindow).length;
          const hasRelevant =
            getFileMeta(cached).hasDedupeKey ||
            rollup.rawDays.some((day) => day >= input.sinceDay && day <= input.untilDay);
          if (!hasRelevant && malformedInWindow === 0) continue;
          malformedRecords += malformedInWindow;
          if (!hasRelevant) {
            skippedFiles += 1;
            continue;
          }
          scannedFiles += 1;
          for (const bucket of rollup.buckets) {
            if (aggregator.addPreAggregated(bucket, dir)) {
              counted = true;
              for (const sessionId of bucket.sessionIds) sessionIds.add(sessionId);
            }
          }
          continue;
        }

        const records = file.preFiltered
          ? file.records
          : file.records.filter(
              (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
            );
        const fileMalformed = file.preFiltered
          ? file.malformedRecords
          : file.malformedRecords.length === 0
            ? []
            : file.malformedRecords.filter(inWindow);
        if (records.length === 0 && fileMalformed.length === 0) continue;

        malformedRecords += fileMalformed.length;
        if (records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of records) {
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageRecordKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          if (aggregator.add(usageRecord, dir)) {
            counted = true;
            if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
          }
        }
      }

      const providerDiscoveryIncomplete = incompleteProviders.has(provider);
      const baseSourceMessage =
        message ?? (files === null ? "No transcript directory on this environment." : null);
      const sourceMessage = providerDiscoveryIncomplete
        ? [
            baseSourceMessage,
            "Linked worktree discovery was incomplete; retaining previously known directories.",
          ]
            .filter(Boolean)
            .join(" ")
        : baseSourceMessage;
      const baseStatus =
        files === null && scannedFiles === 0
          ? "missing"
          : malformedRecords > 0
            ? status === undefined || status === "ok"
              ? "partial"
              : status
            : (status ?? "ok");
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        status: providerDiscoveryIncomplete && baseStatus !== "failed" ? "partial" : baseStatus,
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(refreshing || (fromMemory && counted && transcriptFormats.has(provider))
          ? { refreshing: true }
          : {}),
      });
    }

    yield* settingsService
      .withSettingsSnapshot((currentSettings) =>
        Effect.sync(() => {
          if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
            let pruned = 0;
            for (const [filePath, entry] of fileCache) {
              if (entry.mtimeMs < retentionCutoffMs && deleteFileCache(filePath)) {
                pruned += 1;
                scanFileCacheVersion += 1;
              }
            }
            if (pruned > 0) {
              cacheDirty = true;
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
              }
              for (const [key, entries] of lastFullScans) {
                lastFullScans.set(
                  key,
                  entries.map((entry) =>
                    entry.windowStartMs < retentionCutoffMs
                      ? { ...entry, windowStartMs: retentionCutoffMs }
                      : entry,
                  ),
                );
              }
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
        ),
      );

    const aggregated = aggregator.finish();
    // Reused scans keep their scan time: clients let the newest read win when two servers share a directory.
    const readAt =
      effectiveScannedAtMs < startedAtMs
        ? DateTime.makeUnsafe(effectiveScannedAtMs)
        : yield* DateTime.now;
    const pendingAccessRequests = yield* accessRequests(settings).pipe(
      Effect.provideContext(readerContext),
    );
    const finishedAtMs = yield* Clock.currentTimeMillis;

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      accessRequests: pendingAccessRequests,
    } satisfies UsageSummary;

    const isSettledSummary =
      !fromMemory &&
      !staleFileSnapshot &&
      incompleteProviders.size === 0 &&
      scanFileCacheVersion === fileCacheVersion &&
      pendingAccessRequests.length === 0 &&
      !sources.some(
        (source) =>
          source.refreshing === true || source.status === "partial" || source.status === "failed",
      );
    if (isSettledSummary) {
      rememberSummary(
        summaryCacheKey(input, settings, scanRatesVersion, scanFileCacheVersion),
        summary,
        effectiveScannedAtMs,
      );
      if (isDaily) {
        rememberPersistedSummary(
          persistedSummaryKey(input, settings),
          summary,
          scanRatesVersion,
          scanFileCacheVersion,
        );
      }
    }

    return { summary, fromMemory };
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
      !provisional ? (input.maxStaleMs ?? 0) : 0,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const key = scanKey(input, settings, provisional);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* readWindow(input, settings, provisional).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    return yield* Deferred.await(deferred);
  });

  return { readSummary, refreshRates, awaitPersisted } as const;
});

export const layer = Layer.effect(UsageService, make);
