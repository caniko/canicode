// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import type { ClaudeSettings, ProviderInstanceEnvironment } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { composeWorkspaceConsumerEnv } from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { anchorResolvedExecutablePath } from "@t3tools/shared/shell";

import {
  claudeEffectiveHomeDirectory,
  claudeEnvValue,
  claudeLocalSettingsDirectory,
  readClaudeSettingsEnv,
  resolveClaudeLaunchArgSettingSources,
  resolveOsAccountHomeDirectory,
} from "./ClaudeSkills.ts";

export {
  claudeEffectiveHomeDirectory,
  claudeEnvValue,
  claudeLocalSettingsDirectory,
  resolveOsAccountHomeDirectory,
};

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

/** Reports whether a path depends on the current working directory (relative, or Windows root/drive-relative). */
export function isCwdDependentClaudePath(
  value: string | undefined,
  isWindows: boolean,
): value is string {
  if (value === undefined) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  return isWindows
    ? !/^[a-zA-Z]:[\\/]/.test(trimmed) && !/^[\\/]{2}/.test(trimmed)
    : !trimmed.startsWith("/");
}

/** Anchors a cwd-dependent home path once against the server cwd so all Claude consumers share one default home. */
export function anchorClaudeHomePath(
  raw: string,
  platform: NodeJS.Platform,
  path?: Path.Path,
): string {
  if (platform !== "win32") {
    return path ? path.resolve(raw) : NodePath.posix.resolve(raw);
  }
  const anchored = anchorResolvedExecutablePath(raw, "win32");
  return /^[a-zA-Z]:[\\/]/.test(anchored) || /^[\\/]{2}/.test(anchored)
    ? NodePath.win32.normalize(anchored)
    : anchored;
}

/**
 * Anchors cwd-dependent `HOME` / `USERPROFILE` once against the server cwd (matching Pi S271) so
 * probes, workspace turns, skills, history workers, usage scans, and session discovery all open the
 * exact same default Claude account root when `HOME` is relative (e.g. `HOME=.profile`).
 */
export function anchorClaudeHomeInEnvironment(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  path?: Path.Path,
): NodeJS.ProcessEnv {
  const isWindows = platform === "win32";
  const homeKey = isWindows ? "USERPROFILE" : "HOME";
  const rawPrimary = claudeEnvValue(environment, homeKey, isWindows)?.trim();
  const rawPosixOnWin = isWindows ? claudeEnvValue(environment, "HOME", true)?.trim() : undefined;
  const anchorPrimary = isCwdDependentClaudePath(rawPrimary, isWindows);
  const anchorPosixOnWin = isCwdDependentClaudePath(rawPosixOnWin, true);
  if (!anchorPrimary && !anchorPosixOnWin) return environment;
  const next: NodeJS.ProcessEnv = { ...environment };
  if (anchorPrimary) {
    setOrDeleteClaudeEnv(
      next,
      homeKey,
      anchorClaudeHomePath(rawPrimary, platform, path),
      isWindows,
    );
  }
  if (anchorPosixOnWin) {
    setOrDeleteClaudeEnv(next, "HOME", anchorClaudeHomePath(rawPosixOnWin, platform, path), true);
  }
  return next;
}

/** Reports whether this Claude instance uses an inherited cwd-dependent `CLAUDE_CONFIG_DIR` (when `homePath` is empty). */
export function hasCwdDependentClaudeConfigDir(
  homePath: string,
  environment: Readonly<Record<string, string | undefined>> | undefined,
  isWindows: boolean,
): boolean {
  if (homePath.trim().length > 0 || environment === undefined) return false;
  return isCwdDependentClaudePath(
    claudeEnvValue(environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim(),
    isWindows,
  );
}

/**
 * Single shared resolver for the absolute Claude configuration root (`CLAUDE_CONFIG_DIR` or
 * `<effectiveHome>/.claude`) for a given `cwd` (or server cwd when `cwd` is null/undefined).
 */
export function resolveClaudeProfileDir(input: {
  readonly homePath: string;
  readonly environment: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd: string | null | undefined;
  readonly fallbackHome: string;
  readonly platform: NodeJS.Platform;
  readonly path: Path.Path;
}): string {
  const isWindows = input.platform === "win32";
  const effectiveHome = claudeEffectiveHomeDirectory(
    input.environment,
    input.fallbackHome,
    isWindows,
  );
  const trimmedHomePath = input.homePath.trim();
  if (trimmedHomePath.length > 0) {
    return input.path.resolve(expandHomePath(trimmedHomePath, effectiveHome));
  }
  const rawConfigDir =
    input.environment === undefined
      ? ""
      : (claudeEnvValue(input.environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim() ?? "");
  if (rawConfigDir.length > 0) {
    if (isWindows) {
      return anchorResolvedExecutablePath(rawConfigDir, "win32", input.cwd ?? undefined);
    }
    return input.cwd
      ? input.path.resolve(input.cwd, rawConfigDir)
      : input.path.resolve(rawConfigDir);
  }
  if (isCwdDependentClaudePath(effectiveHome, isWindows)) {
    const anchoredHome = isWindows
      ? anchorResolvedExecutablePath(effectiveHome, "win32", input.cwd ?? undefined)
      : input.cwd
        ? input.path.resolve(input.cwd, effectiveHome)
        : input.path.resolve(effectiveHome);
    return isWindows
      ? NodePath.win32.join(anchoredHome, ".claude")
      : input.path.join(anchoredHome, ".claude");
  }
  return isWindows
    ? NodePath.win32.join(effectiveHome, ".claude")
    : input.path.resolve(input.path.join(effectiveHome, ".claude"));
}

/**
 * Anchors any cwd-dependent `CLAUDE_CONFIG_DIR` or default `HOME`/`USERPROFILE` in `environment`
 * against `cwd` (or server cwd when `cwd` is null/undefined) so out-of-process SDK workers
 * (`forkSession`, `getSessionMessages`, `getSubagentMessages`) and title/investigation spawns
 * select the exact same profile root as the live turn.
 */
export function anchorClaudeProfileEnvironment(input: {
  readonly homePath?: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string | null | undefined;
  readonly fallbackHome: string;
  readonly platform: NodeJS.Platform;
  readonly path: Path.Path;
}): NodeJS.ProcessEnv {
  const isWindows = input.platform === "win32";
  const rawConfigDir =
    (input.homePath?.trim().length ?? 0) > 0
      ? undefined
      : claudeEnvValue(input.environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim();
  const homeKey = isWindows ? "USERPROFILE" : "HOME";
  const rawHome = claudeEnvValue(input.environment, homeKey, isWindows)?.trim();
  const rawPosixHomeOnWin = isWindows
    ? claudeEnvValue(input.environment, "HOME", true)?.trim()
    : undefined;
  const effectiveHome = claudeEffectiveHomeDirectory(
    input.environment,
    input.fallbackHome,
    isWindows,
  );
  const anchorConfigDir = isCwdDependentClaudePath(rawConfigDir, isWindows)
    ? rawConfigDir
    : undefined;
  const anchorPrimaryHome =
    anchorConfigDir === undefined && (rawConfigDir === undefined || rawConfigDir.length === 0)
      ? isCwdDependentClaudePath(rawHome, isWindows)
        ? rawHome
        : isCwdDependentClaudePath(effectiveHome, isWindows)
          ? effectiveHome
          : undefined
      : undefined;
  const anchorPosixHome =
    anchorConfigDir === undefined &&
    (rawConfigDir === undefined || rawConfigDir.length === 0) &&
    isCwdDependentClaudePath(rawPosixHomeOnWin, true)
      ? rawPosixHomeOnWin
      : undefined;
  if (
    anchorConfigDir === undefined &&
    anchorPrimaryHome === undefined &&
    anchorPosixHome === undefined
  ) {
    return input.environment;
  }
  const anchored: NodeJS.ProcessEnv = { ...input.environment };
  const resolveAgainstCwd = (raw: string): string =>
    isWindows
      ? anchorResolvedExecutablePath(raw, "win32", input.cwd ?? undefined)
      : input.cwd
        ? input.path.resolve(input.cwd, raw)
        : input.path.resolve(raw);
  if (anchorConfigDir !== undefined) {
    setOrDeleteClaudeEnv(
      anchored,
      "CLAUDE_CONFIG_DIR",
      resolveAgainstCwd(anchorConfigDir),
      isWindows,
    );
  }
  if (anchorPrimaryHome !== undefined) {
    setOrDeleteClaudeEnv(anchored, homeKey, resolveAgainstCwd(anchorPrimaryHome), isWindows);
  }
  if (anchorPosixHome !== undefined) {
    setOrDeleteClaudeEnv(anchored, "HOME", resolveAgainstCwd(anchorPosixHome), true);
  }
  return anchored;
}

// If the overlay removes HOME, use the OS account home rather than the dirty parent HOME.
export function claudeUnwoundHomeDirectory(
  rawHostEnvironment: Readonly<Record<string, string | undefined>>,
  effectiveEnvironment: Readonly<Record<string, string | undefined>>,
  fallbackHome: string,
  isWindows: boolean,
): string {
  const homeKey = isWindows ? "USERPROFILE" : "HOME";
  const effectiveHome = claudeEnvValue(effectiveEnvironment, homeKey, isWindows)?.trim();
  if (effectiveHome && effectiveHome.length > 0) return effectiveHome;
  const rawHome = claudeEnvValue(rawHostEnvironment, homeKey, isWindows);
  const trimmedFallback = fallbackHome.trim();
  if (rawHome !== undefined || trimmedFallback.length === 0) {
    return resolveOsAccountHomeDirectory() ?? fallbackHome;
  }
  return fallbackHome;
}

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const effectiveHome = claudeEffectiveHomeDirectory(
    environment,
    yield* HostProcess.HomeDirectory,
    isWindows,
  );
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, effectiveHome));
  }
  // Inherited env vars are not shell-expanded, so a literal `~` stays literal.
  const inherited =
    environment === undefined
      ? ""
      : (claudeEnvValue(environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim() ?? "");
  if (inherited.length > 0) {
    return path.resolve(inherited);
  }
  return path.resolve(path.join(effectiveHome, ".claude"));
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const resolvedBaseEnv = anchorClaudeHomeInEnvironment(baseEnv ?? process.env, platform, path);
  const homePath = config.homePath.trim();
  if (homePath.length === 0) return resolvedBaseEnv;
  const resolvedHomePath = yield* resolveClaudeHomePath(config, resolvedBaseEnv);
  return {
    ...resolvedBaseEnv,
    // Changing HOME hides macOS Keychain credentials; use CLAUDE_CONFIG_DIR to keep login access.
    CLAUDE_CONFIG_DIR: resolvedHomePath,
  };
});

// A Claude Code session that launched T3 exports these. A claude spawned with them acts as part of
// that session: its session id, messaging socket and token, and effort.
export const CLAUDE_HOST_SESSION_VARIABLES: ReadonlyArray<string> = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

export function setOrDeleteClaudeEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string | undefined,
  isWindows: boolean,
): void {
  if (isWindows) {
    const target = name.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === target) delete env[key];
    }
  } else {
    delete env[name];
  }
  if (value !== undefined) env[name] = value;
}

/**
 * Reports whether the child Claude process uses a different config root than the in-process SDK's
 * `user` setting source (which reads from the raw server `hostEnvironment`).
 */
export function isClaudeCustomHome(
  config: Pick<ClaudeSettings, "homePath">,
  environment: Readonly<Record<string, string | undefined>>,
  rawHostEnvironment: Readonly<Record<string, string | undefined>>,
  isWindows: boolean,
): boolean {
  if (config.homePath.trim().length > 0) return true;
  const childConfigDir =
    claudeEnvValue(environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim() || undefined;
  const hostConfigDir =
    claudeEnvValue(rawHostEnvironment, "CLAUDE_CONFIG_DIR", isWindows)?.trim() || undefined;
  if (childConfigDir !== hostConfigDir) return true;
  if (childConfigDir !== undefined) return false;
  const homeKey = isWindows ? "USERPROFILE" : "HOME";
  const childHome = claudeEnvValue(environment, homeKey, isWindows)?.trim() || undefined;
  const hostHome = claudeEnvValue(rawHostEnvironment, homeKey, isWindows)?.trim() || undefined;
  return childHome !== hostHome;
}

/**
 * Base env for the Claude processes T3 Code runs, before `makeClaudeEnvironment`.
 * Claude Code reads its entrypoint from the process env, not its settings `env`, so T3 Code applies that override itself.
 */
export const mergeClaudeProcessEnvironment = Effect.fn("mergeClaudeProcessEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "enabled"> &
    Partial<Pick<ClaudeSettings, "launchArgs">>,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const isWindows = platform === "win32";
  const unwoundHost = composeWorkspaceConsumerEnv({
    kind: "provider",
    baseEnv: hostEnvironment,
    isWindows,
    delta: {},
  }).env;
  // S309: Anchor cwd-relative host HOME/USERPROFILE before expanding instance env overrides
  // (e.g. `CLAUDE_CONFIG_DIR=~/.claude-work`) so `~` never expands to a workspace-relative path.
  const anchoredUnwoundHost = anchorClaudeHomeInEnvironment(unwoundHost, platform, path);
  const unwoundHomeRaw = claudeUnwoundHomeDirectory(
    hostEnvironment,
    anchoredUnwoundHost,
    yield* HostProcess.HomeDirectory,
    isWindows,
  );
  const unwoundHome = isCwdDependentClaudePath(unwoundHomeRaw, isWindows)
    ? anchorClaudeHomePath(unwoundHomeRaw, platform, path)
    : unwoundHomeRaw;
  const baseEnvironment: NodeJS.ProcessEnv = {
    ...anchoredUnwoundHost,
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
  };
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) {
    setOrDeleteClaudeEnv(baseEnvironment, name, undefined, isWindows);
  }
  // The desktop runs the server as Node through Electron. Commands Claude runs inherit its env, so
  // an Electron app they start (T3 Code itself, VS Code) would run as Node and exit.
  setOrDeleteClaudeEnv(baseEnvironment, "ELECTRON_RUN_AS_NODE", undefined, isWindows);
  const mergedEnvironment = yield* mergeProviderInstanceEnvironment(
    instanceEnvironment,
    baseEnvironment,
  ).pipe(Effect.provideService(HostProcess.HomeDirectory, unwoundHome));
  // Anchor cwd-relative HOME/USERPROFILE once against server cwd so probes, workspace turns,
  // skills, history, usage, and session discovery all open the exact same default profile root.
  const environment = anchorClaudeHomeInEnvironment(mergedEnvironment, platform, path);
  // A turned-off Claude never runs, so its settings stay unread.
  if (!config.enabled) return environment;
  const effectiveHome = claudeUnwoundHomeDirectory(
    hostEnvironment,
    environment,
    yield* HostProcess.HomeDirectory,
    isWindows,
  );
  const settingSources = resolveClaudeLaunchArgSettingSources(config.launchArgs);
  const settingsEntrypoint = (yield* readClaudeSettingsEnv(
    config,
    undefined,
    environment,
    false,
    undefined,
    settingSources,
  ).pipe(Effect.provideService(HostProcess.HomeDirectory, effectiveHome))).CLAUDE_CODE_ENTRYPOINT;
  return settingsEntrypoint
    ? { ...environment, CLAUDE_CODE_ENTRYPOINT: settingsEntrypoint }
    : environment;
});

/** managed-mcp.json excludes other MCP config and forbids --strict-mcp-config; omit the flag when present. */
export const hasClaudeManagedMcpConfig = Effect.fn("hasClaudeManagedMcpConfig")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const managedMcpConfigPath =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
      : platform === "win32"
        ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
        : "/etc/claude-code/managed-mcp.json";
  return yield* fileSystem.exists(managedMcpConfigPath).pipe(Effect.orElseSucceed(() => false));
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
    instanceId?: string,
  ): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    const isWindows = (yield* HostProcess.Platform) === "win32";
    // S288: A cwd-dependent `CLAUDE_CONFIG_DIR` resolves per session cwd, never against server cwd;
    // never let it collide with an absolute server-cwd profile, and conservatively disallow
    // cross-instance native resume when `instanceId` is provided.
    if (hasCwdDependentClaudeConfigDir(config.homePath, environment, isWindows)) {
      const rawConfigDir =
        claudeEnvValue(environment ?? {}, "CLAUDE_CONFIG_DIR", isWindows)?.trim() ?? "";
      return instanceId !== undefined
        ? `claude:cwd-relative:instance:${instanceId}`
        : `claude:cwd-relative:config:${rawConfigDir}`;
    }
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    // Two instances that reach one Claude home through a symlink share sessions, so they can resume.
    // Only the key uses the real path: the spawn keeps the literal path, which names the Keychain login.
    const canonicalHomePath = yield* fileSystem
      .realPath(resolvedHomePath)
      .pipe(Effect.orElseSucceed(() => resolvedHomePath));
    return `claude:home:${canonicalHomePath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    return `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}`;
  },
);

/** Separate spawn env from login commands to preserve literal paths, including relative inherited values. */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
}): string => {
  const configuration =
    input.configDir !== undefined
      ? ` from ${quotePath(input.cwd)}, with CLAUDE_CONFIG_DIR set to ${quotePath(input.configDir)}`
      : "";
  return `Claude could not authenticate. For subscription login, run \`claude auth login\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};
