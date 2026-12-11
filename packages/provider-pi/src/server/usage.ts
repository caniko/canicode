// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { anchorResolvedExecutablePath } from "@t3tools/shared/shell";
import type { PiSettings } from "../settings.ts";
import {
  PI_ARGUMENTS_WITH_VALUES,
  resolvePiLaunchArgs,
  tryDecodePiFileUri,
} from "./mcpInjection.ts";

const PiScanState = Schema.Struct({ sessionId: Schema.mutableKey(Schema.String) });
const Usage = Schema.Struct({
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  cacheRead: Schema.optional(Schema.Unknown),
  cacheWrite: Schema.optional(Schema.Unknown),
  reasoning: Schema.optional(Schema.Unknown),
  cost: Schema.optional(Schema.Struct({ total: Schema.Unknown })),
});
const Identity = { id: Schema.NonEmptyString, timestamp: Schema.String };
const Model = { provider: Schema.NonEmptyString, model: Schema.NonEmptyString };
const Entry = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session"), id: Schema.NonEmptyString }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literal("message"),
    message: Schema.Union([
      Schema.Struct({
        ...Model,
        role: Schema.Literal("assistant"),
        responseModel: Schema.optional(Schema.NonEmptyString),
        usage: Usage,
      }),
      Schema.Struct({ role: Schema.Literal("toolResult"), usage: Usage }),
    ]),
  }),
  Schema.Struct({ ...Identity, ...Model, type: Schema.Literal("usage"), usage: Usage }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literals(["compaction", "branch_summary"]),
    usage: Usage,
  }),
]);
const decodeEntry = Schema.decodeUnknownOption(Entry);

function parseRecord(parsed: unknown, state: typeof PiScanState.Type): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  if (entry.type === "session") {
    state.sessionId = entry.id;
    return [];
  }
  const timestampMs = parseTimestampMs(entry.timestamp);
  if (timestampMs === null) return [];
  const source = entry.type === "message" ? entry.message : entry;
  const usage = source.usage;
  // Auxiliary tool/summary records lack model attribution; match Pi's breakdown.
  const rateModel =
    "model" in source
      ? "responseModel" in source
        ? (source.responseModel ?? source.model)
        : source.model
      : undefined;
  const model = "provider" in source ? `${source.provider}/${rateModel}` : "Tools/summaries";
  const outputTokens = tokenCount(usage.output);
  const totals = {
    // Pi's input/cache counters are already disjoint.
    uncachedInputTokens: tokenCount(usage.input),
    cachedInputTokens: tokenCount(usage.cacheRead),
    cacheCreationTokens: tokenCount(usage.cacheWrite),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(usage.reasoning)),
  };
  const cost = usage.cost?.total;
  // Omitted Pi rates default to zero; use shared estimates without positive transcript cost.
  const reportedCostUsd =
    typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null;
  if (totalTokens(totals) === 0 && reportedCostUsd === null) return [];
  return [
    {
      provider: "pi",
      timestampMs,
      model,
      ...(rateModel === undefined ? {} : { rateModel }),
      sessionId: state.sessionId,
      totals,
      reportedCostUsd,
      speed: "standard",
      // Forks preserve IDs/timestamps; short random IDs need timestamp/model to avoid cross-session collisions.
      dedupeKey: JSON.stringify(["pi", entry.id, entry.timestamp, model]),
    },
  ];
}

export const piUsageFormat: TranscriptUsageFormat<typeof PiScanState.Type> = {
  selectFields: {
    type: true,
    id: true,
    timestamp: true,
    provider: true,
    model: true,
    usage: true,
    message: { role: true, provider: true, model: true, responseModel: true, usage: true },
  },
  usageMarkers: ['"usage"', '"session"'],
  parseLine: (line, state) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    return parseRecord(parsed, state);
  },
  parseProjected: parseRecord,
  state: { initial: () => ({ sessionId: "" }), schema: PiScanState },
};

export const piUsageReader: ProviderUsageReader<PiSettings, Path.Path> = {
  kind: "transcripts",
  provider: "pi",
  format: piUsageFormat,
  // Pi model IDs are `<provider>/<rate model>`.
  rateModel: (model) => model.slice(model.indexOf("/") + 1),
  directories: Effect.fn("piUsageReader.directories")(function* ({ config, environment }) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    return resolvePiSessionDirs({ config, environment, home, path, platform }).map((dir) => ({
      dir,
    }));
  }),
};

export function piLaunchSessionDir(launchArgs: string): string | undefined {
  const resolved = resolvePiLaunchArgs(launchArgs);
  if (!resolved.ok) return undefined;
  let sessionDir: string | undefined;
  for (let index = 0; index < resolved.args.length; index += 1) {
    const arg = resolved.args[index];
    if (arg === undefined || !PI_ARGUMENTS_WITH_VALUES.has(arg)) continue;
    index += 1;
    if (arg === "--session-dir") sessionDir = resolved.args[index] || undefined;
  }
  return sessionDir;
}

export interface PiPinnedProfile {
  /** Host/instance HOME (USERPROFILE on Windows) strictly from unwound env; undefined preserves absence. */
  readonly pinnedHome: string | undefined;
  readonly explicitAgentDir: string | undefined;
  readonly explicitSessionDir: string | undefined;
}

function piEnvValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
  isWindows: boolean,
): string | undefined {
  if (!isWindows) return environment[name];
  const matched = Object.keys(environment)
    .sort()
    .find((key) => key.toUpperCase() === name);
  return matched === undefined ? undefined : environment[matched];
}

function setOrDeletePiEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string | undefined,
  isWindows: boolean,
): void {
  if (isWindows) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === name) delete env[key];
    }
  } else {
    delete env[name];
  }
  if (value !== undefined) env[name] = value;
}

/**
 * Reads the OS-account home directory directly via `os.userInfo().homedir` (`uv_os_get_passwd` on
 * POSIX, process token on Windows), bypassing dirty `HOME`/`USERPROFILE` in the parent process.
 */
export function resolveOsAccountHomeDirectory(): string | undefined {
  try {
    const homeDir = NodeOS.userInfo().homedir.trim();
    return homeDir.length > 0 ? homeDir : undefined;
  } catch {
    return undefined;
  }
}

function isTildePath(raw: string): boolean {
  return raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\");
}

function expandPiProfilePath(
  raw: string,
  home: string | undefined,
  platform: NodeJS.Platform,
): string {
  const decoded = tryDecodePiFileUri(raw, platform) ?? raw;
  if (isTildePath(decoded)) {
    return home === undefined ? decoded : expandHomePath(decoded, home);
  }
  return decoded;
}

function resolvePiExplicitDir(
  raw: string | undefined,
  envHome: string | undefined,
  path: Path.Path,
  platform: NodeJS.Platform,
): string | undefined {
  if (!raw) return undefined;
  if (/^file:\/\//i.test(raw)) {
    const decoded = tryDecodePiFileUri(raw, platform);
    return decoded === undefined ? raw : anchorPiHomePath(decoded, platform, path);
  }
  if (isTildePath(raw)) {
    return envHome === undefined ? raw : path.resolve(expandHomePath(raw, envHome));
  }
  return path.resolve(raw);
}

function anchorPiHomePath(raw: string, platform: NodeJS.Platform, path?: Path.Path): string {
  if (platform !== "win32") {
    return path ? path.resolve(raw) : NodePath.posix.resolve(raw);
  }
  const anchored = anchorResolvedExecutablePath(raw, "win32");
  return /^[a-zA-Z]:[\\/]/.test(anchored) || /^[\\/]{2}/.test(anchored)
    ? NodePath.win32.normalize(anchored)
    : anchored;
}

/** Captures Pi's host/instance agent-dir, session-dir, and home selectors so workspace `.envrc` cannot redirect them. */
export function resolvePiPinnedProfile(
  environment: Readonly<Record<string, string | undefined>>,
  path: Path.Path,
  options: {
    readonly platform: NodeJS.Platform;
    readonly osAccountHome?: string | undefined;
  },
): PiPinnedProfile {
  const isWindows = options.platform === "win32";
  const envHome =
    piEnvValue(environment, isWindows ? "USERPROFILE" : "HOME", isWindows)?.trim() || undefined;
  // libuv copies an omitted USERPROFILE from the real parent. Pin the clean account home
  // instead, and anchor relative homes once so launches and history reads agree.
  const rawPinnedHome =
    envHome ??
    (isWindows
      ? options.osAccountHome !== undefined
        ? options.osAccountHome
        : resolveOsAccountHomeDirectory()
      : undefined);
  const pinnedHome =
    rawPinnedHome === undefined
      ? undefined
      : anchorPiHomePath(rawPinnedHome, options.platform, path);
  const rawAgentDir = piEnvValue(environment, "PI_CODING_AGENT_DIR", isWindows);
  const rawSessionDir = piEnvValue(environment, "PI_CODING_AGENT_SESSION_DIR", isWindows);
  return {
    pinnedHome,
    explicitAgentDir: resolvePiExplicitDir(rawAgentDir, pinnedHome, path, options.platform),
    explicitSessionDir: resolvePiExplicitDir(rawSessionDir, pinnedHome, path, options.platform),
  };
}

/** Pins Pi's host/instance profile selectors onto a child env without synthesizing absent overrides. */
export function applyPiPinnedProfile(
  env: NodeJS.ProcessEnv,
  profile: PiPinnedProfile,
  isWindows: boolean,
): void {
  setOrDeletePiEnv(env, "PI_CODING_AGENT_DIR", profile.explicitAgentDir, isWindows);
  setOrDeletePiEnv(env, "PI_CODING_AGENT_SESSION_DIR", profile.explicitSessionDir, isWindows);
  const homeKey = isWindows ? "USERPROFILE" : "HOME";
  setOrDeletePiEnv(env, homeKey, profile.pinnedHome, isWindows);
}

/** The home Pi resolves `~` against: the instance's HOME (USERPROFILE on Windows), else the host's. */
export function piHome(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
): string {
  const isWindows = platform === "win32";
  const raw =
    piEnvValue(environment, isWindows ? "USERPROFILE" : "HOME", isWindows)?.trim() || hostHome;
  return raw ? anchorPiHomePath(raw, platform) : raw;
}

/**
 * Resolves all session JSONL roots for a Pi instance, shared by usage scanning and onboarding
 * session discovery (S299): includes an absolute/home-relative `--session-dir` override when
 * configured while retaining Pi's standard session directory for terminal sessions.
 */
export function resolvePiSessionDirs(input: {
  readonly config: Pick<PiSettings, "launchArgs"> | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly home: string;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
}): ReadonlyArray<string> {
  const { config, environment, home, path, platform } = input;
  const isWindows = platform === "win32";
  const rawEnvHome =
    piEnvValue(environment, isWindows ? "USERPROFILE" : "HOME", isWindows)?.trim() || undefined;
  // Match Pi's child `os.homedir()` fallback (`uv_os_get_passwd` / Windows process token) for
  // both `~/` expansion and the default `.pi/agent/sessions` root when HOME/USERPROFILE is absent.
  // Anchor any cwd-relative home against the server cwd to match `resolvePiPinnedProfile` (S271).
  const rawTildeHome = rawEnvHome ?? resolveOsAccountHomeDirectory();
  const tildeHome =
    rawTildeHome === undefined ? undefined : anchorPiHomePath(rawTildeHome, platform, path);
  const launchHome = tildeHome ?? anchorPiHomePath(home, platform, path);
  const sessionDirArg = config === undefined ? undefined : piLaunchSessionDir(config.launchArgs);
  const launchDir =
    sessionDirArg === undefined
      ? undefined
      : expandPiProfilePath(sessionDirArg, tildeHome, platform);
  const rawSessionDir = piEnvValue(environment, "PI_CODING_AGENT_SESSION_DIR", isWindows);
  const rawAgentDir = piEnvValue(environment, "PI_CODING_AGENT_DIR", isWindows);
  const explicitTildeUnresolved =
    tildeHome === undefined &&
    ((rawSessionDir !== undefined && isTildePath(rawSessionDir)) ||
      (rawSessionDir === undefined && rawAgentDir !== undefined && isTildePath(rawAgentDir)));
  const dirs: Array<string> = [];
  const pushUnique = (dir: string) => {
    const normalized = isWindows ? dir.toLowerCase() : dir;
    if (!dirs.some((existing) => (isWindows ? existing.toLowerCase() : existing) === normalized)) {
      dirs.push(dir);
    }
  };
  // S306: Anchor relative `--session-dir` against server cwd (matching `buildPiRpcLaunch`)
  // so usage and session discovery never drop sessions written under a relative `--session-dir`.
  if (launchDir !== undefined) {
    pushUnique(anchorPiHomePath(launchDir, platform, path));
  }
  if (!explicitTildeUnresolved) {
    pushUnique(resolvePiSessionsDir(environment, launchHome, path, isWindows, tildeHome));
  }
  return dirs;
}

/** Where Pi stores session JSONL files for a provider environment, matching Pi's own lookup. */
export function resolvePiSessionsDir(
  environment: NodeJS.ProcessEnv,
  home: string,
  path: Path.Path,
  isWindows = false,
  tildeHome?: string | undefined,
): string {
  const platform: NodeJS.Platform = isWindows ? "win32" : "linux";
  const envHome =
    piEnvValue(environment, isWindows ? "USERPROFILE" : "HOME", isWindows)?.trim() || undefined;
  const rawTildeHome = envHome ?? tildeHome ?? resolveOsAccountHomeDirectory();
  const effectiveTildeHome =
    rawTildeHome === undefined ? undefined : anchorPiHomePath(rawTildeHome, platform, path);
  const anchoredHome = home ? anchorPiHomePath(home, platform, path) : home;
  const sessionDir = piEnvValue(environment, "PI_CODING_AGENT_SESSION_DIR", isWindows);
  if (sessionDir)
    return path.resolve(expandPiProfilePath(sessionDir, effectiveTildeHome, platform));
  const agentDir = piEnvValue(environment, "PI_CODING_AGENT_DIR", isWindows);
  return path.resolve(
    agentDir
      ? expandPiProfilePath(agentDir, effectiveTildeHome, platform)
      : path.join(anchoredHome, ".pi", "agent"),
    "sessions",
  );
}
