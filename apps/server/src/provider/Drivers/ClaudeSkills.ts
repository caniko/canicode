// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ClaudeSettings, ServerProviderSkill } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseCliArgs, tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import {
  anchorResolvedExecutablePath,
  readBoundedRegularFileDetailed,
} from "@t3tools/shared/shell";
import { resolveGitMetadataCat } from "../../project/gitMetadataCat.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { parse as parseYamlDocument } from "yaml";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import { claudeAccountConfigPath, readClaudeOauthAccount } from "../claudeResetCredits.ts";
import {
  parseGitfileTarget,
  resolveGitDirectoryPointer,
  resolveGitDirectoryPointerDetailed,
  resolveGitFilePointer,
  resolveGitFilePointerDetailed,
  stripGitMetadataTrailingNewlines,
} from "../../project/worktreeContainer.ts";
import {
  type GitFileRead,
  resolveCommonGitMainCheckout,
  sameGitObject,
} from "../../project/gitMainCheckout.ts";

type ClaudeSkillScope = "user" | "project";

type ClaudeSkillRoot = {
  readonly directory: string;
  readonly scope: ClaudeSkillScope;
  readonly prefix?: string;
  readonly synced?: boolean;
};

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
    };

/** Claude accepts YAML 1.1 booleans that this YAML 1.2 parser leaves as strings or numbers. */
function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

function parseSkillFrontmatter(contents: string): SkillFrontmatter {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) {
    return { kind: "missing" };
  }

  const frontmatter = match[1] ?? "";
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    // Repair Claude's accepted ': ' scalars without disturbing comments or YAML structure.
    const repaired = frontmatter.replace(
      /^([\w-]+:[ \t]*)([^\r\n]*)/gm,
      (line, prefix: string, value: string) => {
        const scalar = value.split(/[ \t]+#/)[0] ?? "";
        if (!/:[ \t]/.test(scalar) || /^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(scalar)) {
          return line;
        }
        return `${prefix}${JSON.stringify(scalar)}${value.slice(scalar.length)}`;
      },
    );
    try {
      parsed = parseYamlDocument(repaired);
    } catch {
      return { kind: "malformed" };
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return {
    kind: "parsed",
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
  };
}

// A caller-supplied environment is a plain object, without Windows' case-insensitive keys.
function windowsEnvironmentValue(environment: NodeJS.ProcessEnv, name: string) {
  const key = name.toLowerCase();
  return Object.entries(environment)
    .find(([candidate]) => candidate.toLowerCase() === key)?.[1]
    ?.trim();
}

function claudeManagedDirectory(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode";
  }
  if (platform === "win32") {
    const programFiles = windowsEnvironmentValue(environment, "ProgramFiles");
    return programFiles ? path.join(programFiles, "ClaudeCode") : undefined;
  }
  return "/etc/claude-code";
}

function claudeManagedDirectories(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const managedDirectory = claudeManagedDirectory(path, platform, environment);
  const programData =
    platform === "win32" ? windowsEnvironmentValue(environment, "ProgramData") : undefined;
  const directories: Array<string> = [];
  if (programData) {
    directories.push(path.join(programData, "ClaudeCode"));
  }
  if (managedDirectory && !directories.includes(managedDirectory)) {
    directories.push(managedDirectory);
  }
  return directories;
}

function claudeManagedSettingsPaths(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  return claudeManagedDirectories(path, platform, environment).map((directory) =>
    path.join(directory, "managed-settings.json"),
  );
}

const readClaudeManagedSettingsPaths = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths: Array<string> = [];
  for (const managedDirectory of claudeManagedDirectories(path, platform, environment)) {
    paths.push(path.join(managedDirectory, "managed-settings.json"));
    const dropInDirectory = path.join(managedDirectory, "managed-settings.d");
    const dropIns = yield* fileSystem
      .readDirectory(dropInDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of dropIns
      .filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
      .toSorted()) {
      paths.push(path.join(dropInDirectory, name));
    }
  }
  return paths;
});

/** Claude Code settings files, lowest precedence first. */
function claudeSettingsPaths(
  path: Path.Path,
  configDirPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  repositoryRoot?: string,
  settingSources: ReadonlyArray<ClaudeSettingSource> = DEFAULT_CLAUDE_SETTING_SOURCES,
): ReadonlyArray<string> {
  const includeUser = settingSources.includes("user");
  const includeProject = settingSources.includes("project");
  const includeLocal = settingSources.includes("local");
  const root = repositoryRoot !== undefined && repositoryRoot !== cwd ? repositoryRoot : undefined;
  return [
    ...(includeUser ? [path.join(configDirPath, "settings.json")] : []),
    ...(cwd && includeProject ? [path.join(cwd, ".claude", "settings.json")] : []),
    ...(cwd && includeLocal ? [path.join(cwd, ".claude", "settings.local.json")] : []),
    ...(root && includeLocal ? [path.join(root, ".claude", "settings.local.json")] : []),
    path.join(configDirPath, "remote-settings.json"),
    ...claudeManagedSettingsPaths(path, platform, environment),
  ];
}

const MAX_CLAUDE_GIT_METADATA_BYTES = 16 * 1024;
const CLAUDE_GIT_METADATA_DEADLINE_MS = 750;
const CLAUDE_BLOCKED_GIT_FILE_RETRY_MS = 60_000;
const MAX_CLAUDE_BLOCKED_GIT_FILES = 256;
const blockedClaudeGitFiles = new Map<string, number>();

function deferClaudeGitFile(filePath: string, now: number) {
  if (blockedClaudeGitFiles.size >= MAX_CLAUDE_BLOCKED_GIT_FILES) {
    blockedClaudeGitFiles.delete(blockedClaudeGitFiles.keys().next().value!);
  }
  blockedClaudeGitFiles.set(filePath, now + CLAUDE_BLOCKED_GIT_FILE_RETRY_MS);
}

const readDetailedClaudeGitFileUnbounded = Effect.fnUntraced(function* (filePath: string) {
  const failed = { kind: "failed" } as const;
  const notFound = { kind: "notFound" } as const;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32") {
    const existingRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    const runner = Option.isSome(existingRunner) ? existingRunner.value : undefined;
    if (runner !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      const pinnedCat = yield* resolveGitMetadataCat(
        yield* HostProcess.Environment,
        fileSystem,
        path,
      );
      if (pinnedCat !== undefined) {
        return yield* runner
          .run({
            ...pinnedCat,
            args: ["--", filePath],
            timeout: `${CLAUDE_GIT_METADATA_DEADLINE_MS} millis`,
            timeoutBehavior: "timedOutResult",
            maxOutputBytes: MAX_CLAUDE_GIT_METADATA_BYTES,
            outputMode: "error",
          })
          .pipe(
            Effect.flatMap((result): Effect.Effect<GitFileRead> => {
              if (result.timedOut) {
                deferClaudeGitFile(filePath, now);
                return Effect.succeed(failed);
              }
              if (result.code === 0 && !result.stdoutTruncated) {
                return Effect.succeed({ kind: "ok" as const, content: result.stdout });
              }
              return fileSystem.stat(filePath).pipe(
                Effect.match({
                  onSuccess: () => failed,
                  onFailure: (error) => (error.reason._tag === "NotFound" ? notFound : failed),
                }),
              );
            }),
            Effect.orElseSucceed(() => failed),
          );
      }
    }
  }
  // R35 + R36: Open non-blockingly (`O_RDONLY | O_NONBLOCK` on POSIX so FIFOs cannot pin a libuv
  // worker), fstat the opened handle, and read at most `MAX_CLAUDE_GIT_METADATA_BYTES + 1` bytes.
  const result = yield* Effect.promise(() =>
    readBoundedRegularFileDetailed(filePath, MAX_CLAUDE_GIT_METADATA_BYTES),
  );
  if (result.status === "ok") return { kind: "ok" as const, content: result.content };
  return result.status === "not-found" ? notFound : failed;
});

const readDetailedClaudeGitFile = Effect.fnUntraced(function* (filePath: string) {
  const now = yield* Clock.currentTimeMillis;
  if ((blockedClaudeGitFiles.get(filePath) ?? 0) > now) return { kind: "failed" } as const;
  blockedClaudeGitFiles.delete(filePath);
  const outcome = yield* readDetailedClaudeGitFileUnbounded(filePath).pipe(
    Effect.timeoutOption(`${CLAUDE_GIT_METADATA_DEADLINE_MS} millis`),
  );
  if (Option.isSome(outcome)) return outcome.value;
  deferClaudeGitFile(filePath, yield* Clock.currentTimeMillis);
  return { kind: "failed" } as const;
});

const readBoundedClaudeGitFile = Effect.fnUntraced(function* (filePath: string) {
  const result = yield* readDetailedClaudeGitFile(filePath);
  return result.kind === "ok" ? result.content : undefined;
});

const checkLinkedGitBacklink = Effect.fnUntraced(function* (
  admin: string,
  common: string,
  backlink: string,
  gitFile: string,
  isWindows: boolean,
) {
  const path = yield* Path.Path;
  return yield* sameGitObject(path.dirname(admin), path.join(common, "worktrees"), isWindows).pipe(
    Effect.flatMap((matches) =>
      matches ? sameGitObject(backlink, gitFile, isWindows) : Effect.succeed(false),
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? false : undefined)),
    Effect.timeoutOption(`${CLAUDE_GIT_METADATA_DEADLINE_MS} millis`),
    Effect.map(Option.getOrUndefined),
  );
});

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads back to
// <main>/.git and whose gitdir backlink must match this checkout's `.git` file. A bare repository
// or an unverified/stale pointer keeps its own checkout root.
// Untraced because claudeLocalSettingsDirectory already owns the span.
const mainCheckoutRoot = Effect.fnUntraced(function* (checkout: string) {
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const gitPath = path.join(checkout, ".git");
  const pointer = yield* readDetailedClaudeGitFile(gitPath);
  if (pointer.kind === "failed") return undefined;
  if (pointer.kind === "notFound") return checkout;
  const gitDir = parseGitfileTarget(pointer.content);
  if (gitDir === undefined) return checkout;
  // R67: Resolve `.git`, `commondir`, and `gitdir` physically without lexical `..` folding.
  const worktreeResult = yield* resolveGitDirectoryPointerDetailed(checkout, gitDir, isWindows);
  if (worktreeResult.kind !== "ok") return worktreeResult.kind === "error" ? undefined : checkout;
  const worktreeGitDir = worktreeResult.path;
  const commonRead = yield* readDetailedClaudeGitFile(path.join(worktreeGitDir, "commondir"));
  if (commonRead.kind === "notFound") return checkout;
  if (commonRead.kind === "failed") return undefined;
  const commonDir = stripGitMetadataTrailingNewlines(commonRead.content);
  if (!commonDir) return undefined;
  const worktreeRead = yield* readDetailedClaudeGitFile(path.join(worktreeGitDir, "gitdir"));
  if (worktreeRead.kind !== "ok") return undefined;
  const worktreeFile = stripGitMetadataTrailingNewlines(worktreeRead.content);
  if (!worktreeFile) return undefined;
  const commonResult = yield* resolveGitDirectoryPointerDetailed(
    worktreeGitDir,
    commonDir,
    isWindows,
  );
  if (commonResult.kind !== "ok") return commonResult.kind === "error" ? undefined : checkout;
  const common = commonResult.path;
  const resolvedBacklink = yield* resolveGitFilePointerDetailed(
    worktreeGitDir,
    worktreeFile,
    isWindows,
  );
  if (resolvedBacklink.kind !== "ok")
    return resolvedBacklink.kind === "error" ? undefined : checkout;
  const verified = yield* checkLinkedGitBacklink(
    worktreeGitDir,
    common,
    resolvedBacklink.filePath,
    gitPath,
    isWindows,
  );
  if (verified === undefined) return undefined;
  if (!verified) return checkout;
  const config = yield* readDetailedClaudeGitFile(path.join(common, "config"));
  if (config.kind === "failed") return undefined;
  const resolved = yield* resolveCommonGitMainCheckout({
    commonGitDir: common,
    configText: config.kind === "ok" ? config.content : "",
    isWindows,
    readFile: readDetailedClaudeGitFile,
  });
  return resolved.incomplete ? undefined : (resolved.mainCheckout ?? checkout);
});

// Claude Code keeps .claude/settings.local.json at the repository root, or in cwd outside a
// repository, on Windows, or when the root is home. Its owner check is skipped, so callers must
// stay safe when Claude Code ignores the root file.
export const claudeLocalSettingsDirectory = Effect.fn("claudeLocalSettingsDirectory")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return cwd;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const marker = yield* fileSystem.stat(path.join(directory, ".git")).pipe(
      Effect.map((info) => info.type),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? null : undefined)),
    );
    if (marker === undefined) return undefined;
    if (marker !== null) {
      if (marker !== "Directory" && marker !== "File") return undefined;
      const root = marker === "Directory" ? directory : yield* mainCheckoutRoot(directory);
      return root === (yield* HostProcess.HomeDirectory) ? cwd : root;
    }
    if (path.dirname(directory) === directory) return cwd;
  }
});

// Untraced: skill discovery resolves every distinct plugin project path, too often for spans.
const findRepositoryRoot = Effect.fnUntraced(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(cwd);
  while (true) {
    const isRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isRoot) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
});

const findPluginRepositoryRoot = Effect.fnUntraced(function* (cwd: string) {
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const root = yield* findRepositoryRoot(cwd);
  if (root === undefined) return undefined;
  const gitFile = (yield* readBoundedClaudeGitFile(path.join(root, ".git"))) ?? "";
  const gitFileTarget = parseGitfileTarget(gitFile);
  if (gitFileTarget === undefined) return root;
  // R67: Resolve `.git`, `commondir`, and `gitdir` physically without lexical `..` folding.
  const gitDirectory = yield* resolveGitDirectoryPointer(root, gitFileTarget, isWindows);
  if (gitDirectory === undefined) return root;
  const commonFile = stripGitMetadataTrailingNewlines(
    (yield* readBoundedClaudeGitFile(path.join(gitDirectory, "commondir"))) ?? "",
  );
  const worktreeFile = stripGitMetadataTrailingNewlines(
    (yield* readBoundedClaudeGitFile(path.join(gitDirectory, "gitdir"))) ?? "",
  );
  if (!commonFile || !worktreeFile) return root;
  const commonDirectory = yield* resolveGitDirectoryPointer(gitDirectory, commonFile, isWindows);
  if (commonDirectory === undefined) return root;
  const resolvedBacklink = yield* resolveGitFilePointer(gitDirectory, worktreeFile, isWindows);
  if (resolvedBacklink.kind !== "ok") return root;
  if (
    !(yield* checkLinkedGitBacklink(
      gitDirectory,
      commonDirectory,
      resolvedBacklink.filePath,
      path.join(root, ".git"),
      isWindows,
    ))
  )
    return root;
  // Claude shares plugin install records across linked worktrees, using their common repository.
  return path.basename(commonDirectory) === ".git"
    ? path.dirname(commonDirectory)
    : commonDirectory;
});

/**
 * The CLI validates the whole map, not each entry: verified against it, one
 * entry with an unknown value (or a boolean) makes it drop every override in
 * that file, so this schema does the same rather than applying the valid
 * siblings the CLI ignores.
 */
const SkillOverrideValue = Schema.Literals(["on", "name-only", "user-invocable-only", "off"]);

// Lenient because these settings files are hand-edited and Claude Code itself
// tolerates comments and trailing commas in them.
const SkillSettingsRecord = Schema.Struct({
  skillOverrides: Schema.optional(Schema.Record(Schema.String, SkillOverrideValue)),
  enabledPlugins: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  syncClaudeAiPlugins: Schema.optional(Schema.Unknown),
  syncClaudeAiSkills: Schema.optional(Schema.Unknown),
});
const SkillSettings = fromLenientJson(SkillSettingsRecord);
const decodeSkillSettings = Schema.decodeUnknownEffect(SkillSettings);
const decodeSkillSettingsRecord = Schema.decodeUnknownEffect(SkillSettingsRecord);

type SkillOverride = {
  readonly enabled: boolean;
  readonly userInvocationOnly: boolean;
};

function parseSkillOverride(value: typeof SkillOverrideValue.Type): SkillOverride {
  switch (value) {
    case "off":
      return { enabled: false, userInvocationOnly: false };
    case "user-invocable-only":
      return { enabled: true, userInvocationOnly: true };
    case "on":
    case "name-only":
      return { enabled: true, userInvocationOnly: false };
  }
}

/**
 * Resolves the exact Claude settings files read by skill/plugin discovery, using the nearest
 * repository/worktree root for `.claude/settings.local.json`.
 */
const resolveClaudeSkillSettingsPaths = Effect.fnUntraced(function* (
  configDirPath: string,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
  settingSources: ReadonlyArray<ClaudeSettingSource> = DEFAULT_CLAUDE_SETTING_SOURCES,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const repositoryRoot =
    cwd !== undefined && settingSources.includes("local")
      ? yield* findRepositoryRoot(cwd)
      : undefined;
  return claudeSettingsPaths(
    path,
    configDirPath,
    cwd,
    platform,
    environment,
    repositoryRoot,
    settingSources,
  );
});

const readSkillSettings = Effect.fn("readSkillSettings")(function* (
  configDirPath: string,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
  settingSources: ReadonlyArray<ClaudeSettingSource> = DEFAULT_CLAUDE_SETTING_SOURCES,
  launchSettings?: Readonly<Record<string, unknown>>,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const overridesByName = new Map<string, SkillOverride>();
  const enabledPlugins = new Map<string, boolean>();
  const managedPluginNames = new Set<string>();
  const remoteSettingsPath = path.join(configDirPath, "remote-settings.json");
  const managedPaths = new Set([
    remoteSettingsPath,
    ...claudeManagedSettingsPaths(path, platform, environment),
  ]);
  let syncedPluginsHidden = false;
  let syncedSkillsHidden = false;
  const projectSettingsPath =
    cwd === undefined ? undefined : path.join(cwd, ".claude", "settings.json");

  const applyParsedSkillSettings = (
    parsed: Schema.Schema.Type<typeof SkillSettings> | undefined,
    options: { readonly isManaged: boolean; readonly isProjectSettings: boolean },
  ) => {
    for (const [name, value] of Object.entries(parsed?.skillOverrides ?? {})) {
      overridesByName.set(name, parseSkillOverride(value));
    }
    for (const [key, enabled] of Object.entries(parsed?.enabledPlugins ?? {})) {
      if (typeof enabled === "boolean") {
        enabledPlugins.set(key, enabled);
        if (options.isManaged && key.includes("@")) {
          managedPluginNames.add(pluginNameKey(key.slice(0, key.indexOf("@"))));
        }
      } else {
        // Extended formats replace lower-precedence values without enabling the plugin here.
        enabledPlugins.delete(key);
      }
    }
    // Claude ignores this switch in shared project settings, and honors only false.
    if (parsed?.syncClaudeAiPlugins === false && !options.isProjectSettings) {
      syncedPluginsHidden = true;
    }
    if (parsed?.syncClaudeAiSkills === false && !options.isProjectSettings) {
      syncedSkillsHidden = true;
    }
  };

  const allPaths = yield* resolveClaudeSkillSettingsPaths(
    configDirPath,
    cwd,
    environment,
    settingSources,
  );
  const nonManagedPaths = allPaths.filter((settingsPath) => !managedPaths.has(settingsPath));
  const orderedManagedPaths = allPaths.filter((settingsPath) => managedPaths.has(settingsPath));

  const readAndApplyFile = Effect.fnUntraced(function* (settingsPath: string, isManaged: boolean) {
    const fileRead = yield* Effect.promise(() =>
      readBoundedRegularFileDetailed(settingsPath, MAX_CLAUDE_SETTINGS_FILE_BYTES),
    );
    if (fileRead.status !== "ok") {
      if (fileRead.status !== "not-found") {
        yield* Effect.logDebug("claude settings file is unreadable; ignoring skill settings", {
          path: settingsPath,
          status: fileRead.status,
        });
      }
      return;
    }

    const parsed = yield* decodeSkillSettings(fileRead.content).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("claude settings file is unreadable; ignoring skill settings", {
          path: settingsPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    applyParsedSkillSettings(parsed, {
      isManaged,
      isProjectSettings: settingsPath === projectSettingsPath,
    });
  });

  for (const settingsPath of nonManagedPaths) {
    yield* readAndApplyFile(settingsPath, false);
  }
  if (launchSettings !== undefined) {
    const parsedLaunch = yield* decodeSkillSettingsRecord(launchSettings).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    applyParsedSkillSettings(parsedLaunch, { isManaged: false, isProjectSettings: false });
  }
  for (const settingsPath of orderedManagedPaths) {
    yield* readAndApplyFile(settingsPath, true);
  }

  return {
    skillOverrides: overridesByName,
    enabledPlugins,
    managedPluginNames,
    syncedPluginsHidden,
    syncedSkillsHidden,
  };
});

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodeInstalledPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    scope: Schema.Literals(["user", "project", "local", "managed"]),
    installPath: Schema.NonEmptyString,
    projectPath: Schema.optional(Schema.NonEmptyString),
  }),
);
const PluginManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optional(Schema.NonEmptyString),
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    defaultEnabled: Schema.optional(Schema.Unknown),
  }),
);
const KnownMarketplaces = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeKnownMarketplace = Schema.decodeUnknownOption(
  Schema.Struct({ installLocation: Schema.NonEmptyString }),
);
const MarketplaceManifest = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeMarketplaceEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    source: Schema.Unknown,
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  }),
);

const SyncedPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeSyncedPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    pluginId: Schema.String,
    name: Schema.String,
    generation: Schema.optional(Schema.Number),
  }),
);
const ACCOUNT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Claude compares plugin names case-insensitively. */
function pluginNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Claude's folder for a synced row: reserved characters become `_`, trailing dots and spaces go. */
function syncedPluginDirectoryName(name: string): string {
  const replaced = name.replace(/[<>:"|?*\\/]/g, "_");
  let end = replaced.length;
  while (end > 0 && (replaced[end - 1] === "." || replaced[end - 1] === " ")) end--;
  return replaced.slice(0, end);
}

function isInsideDirectory(path: Path.Path, directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const readPluginManifest = Effect.fn("readPluginManifest")(function* (pluginPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem
    .readFileString(path.join(pluginPath, ".claude-plugin", "plugin.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PluginManifest)),
      Effect.orElseSucceed(() => undefined),
    );
});

/** Declared skill folders that exist inside the install, through symlinks too, as the native loader requires. */
const containedSkillDirectories = Effect.fn("containedSkillDirectories")(function* (
  installPath: string,
  declared: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalInstallPath = yield* fileSystem
    .realPath(installPath)
    .pipe(Effect.orElseSucceed(() => undefined));
  const directories: Array<string> = [];
  for (const relative of declared) {
    const directory = path.resolve(installPath, relative);
    if (!isInsideDirectory(path, installPath, directory) || canonicalInstallPath === undefined) {
      continue;
    }
    const canonicalDirectory = yield* fileSystem
      .realPath(directory)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      canonicalDirectory !== undefined &&
      isInsideDirectory(path, canonicalInstallPath, canonicalDirectory)
    ) {
      directories.push(directory);
    }
  }
  return directories;
});

const pluginSkillRoots = Effect.fn("pluginSkillRoots")(function* (
  installPath: string,
  scope: ClaudeSkillScope,
  prefix: string,
  manifest: typeof PluginManifest.Type | undefined,
  entrySkills?: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultDirectory = path.join(installPath, "skills");
  // A root-sourced marketplace entry's skills list replaces the plugin's skills; `./` means skills/.
  const entryDirectories =
    entrySkills === undefined ? [] : yield* containedSkillDirectories(installPath, entrySkills);
  if (entryDirectories.length > 0) {
    return entryDirectories.map((directory) => ({
      directory: directory === installPath ? defaultDirectory : directory,
      scope,
      prefix,
    }));
  }
  const roots: Array<ClaudeSkillRoot> = [];
  const hasDefaultDirectory = yield* fileSystem
    .exists(defaultDirectory)
    .pipe(Effect.orElseSucceed(() => false));
  if (hasDefaultDirectory) roots.push({ directory: defaultDirectory, scope, prefix });
  const declared = manifest?.skills;
  if (declared === undefined && !hasDefaultDirectory) {
    const hasRootSkill = yield* fileSystem
      .exists(path.join(installPath, "SKILL.md"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasRootSkill) roots.push({ directory: installPath, scope, prefix });
  }
  const declaredDirectories = yield* containedSkillDirectories(
    installPath,
    typeof declared === "string" ? [declared] : (declared ?? []),
  );
  for (const directory of declaredDirectories) roots.push({ directory, scope, prefix });
  return roots;
});

/** The `<org>_<account>` folder Claude syncs the signed-in account's claude.ai plugins into. */
const resolveSyncedPluginBucket = Effect.fn("resolveSyncedPluginBucket")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const hasExplicitConfigDir = Boolean(
    config.homePath.trim() || claudeEnvValue(environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim(),
  );
  // S285: When no explicit config dir is set, `.claude.json` sits next to the resolved `.claude`
  // folder (`path.dirname(configDirPath)`), not under the server-relative `HostProcess.HomeDirectory`.
  const accountConfigPath = yield* claudeAccountConfigPath(
    hasExplicitConfigDir ? configDirPath : undefined,
  ).pipe(
    hasExplicitConfigDir
      ? (effect) => effect
      : Effect.provideService(HostProcess.HomeDirectory, path.dirname(configDirPath)),
  );
  const account = yield* readClaudeOauthAccount(accountConfigPath);
  const organizationId =
    claudeEnvValue(environment, "CLAUDE_CODE_ORGANIZATION_UUID", isWindows) ??
    account?.organizationUuid;
  // A stored claude.ai login names its own account; an injected token uses the env account.
  const environmentAccountId = claudeEnvValue(environment, "CLAUDE_CODE_ACCOUNT_UUID", isWindows);
  const accountId =
    account !== undefined && !claudeEnvValue(environment, "CLAUDE_CODE_OAUTH_TOKEN", isWindows)
      ? typeof account.accountUuid === "string"
        ? account.accountUuid
        : undefined
      : environmentAccountId && ACCOUNT_UUID_PATTERN.test(environmentAccountId)
        ? environmentAccountId
        : "unbound";
  if (
    !organizationId ||
    !accountId ||
    !ACCOUNT_UUID_PATTERN.test(organizationId) ||
    (accountId !== "unbound" && !ACCOUNT_UUID_PATTERN.test(accountId))
  ) {
    return undefined;
  }
  return `${organizationId.toLowerCase()}_${accountId.toLowerCase()}`;
});

/** A plugin folder itself, or else the manifest-bearing plugins directly inside it. */
const expandInlinePluginDirectory = Effect.fn("expandInlinePluginDirectory")(function* (
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (candidate: string) =>
    fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
  for (const component of [path.join(".claude-plugin", "plugin.json"), "skills", "SKILL.md"]) {
    if (yield* exists(path.join(directory, component))) return [directory];
  }
  const children = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return yield* Effect.filter(
    [...children].sort().map((child) => path.join(directory, child)),
    (child) => exists(path.join(child, ".claude-plugin", "plugin.json")),
  );
});

/**
 * Plugin folders Claude Code loads inline, from --plugin-dir launch arguments and then
 * CLAUDE_CODE_PLUGIN_DIRS, and their plugin names.
 */
const discoverInlinePluginSkillRoots = Effect.fn("discoverInlinePluginSkillRoots")(function* (
  launchArgPluginDirectories: ReadonlyArray<string>,
  environmentPluginDirectories: string | undefined,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  managedPluginNames: ReadonlySet<string>,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const roots: Array<ClaudeSkillRoot> = [];
  const names = new Set<string>();
  const seen = new Set<string>();
  const directories = [
    // Claude resolves a relative --plugin-dir against its cwd and expands no `~` in it.
    ...launchArgPluginDirectories
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => path.resolve(cwd ?? ".", directory)),
    // Claude skips relative CLAUDE_CODE_PLUGIN_DIRS entries rather than resolving them.
    ...(environmentPluginDirectories ?? "")
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => expandHomePath(entry.trim(), home))
      .filter((directory) => directory && path.isAbsolute(directory))
      .map((directory) => path.resolve(directory)),
  ];
  for (const directory of directories) {
    for (const installPath of yield* expandInlinePluginDirectory(directory)) {
      if (seen.has(installPath)) continue;
      seen.add(installPath);
      const manifest = yield* readPluginManifest(installPath);
      const prefix = manifest?.name ?? path.basename(installPath);
      // A `<name>@inline` setting wins; otherwise the manifest's `defaultEnabled` decides.
      const setting = enabledPlugins.get(`${prefix}@inline`);
      if (setting === false || (setting === undefined && manifest?.defaultEnabled === false)) {
        continue;
      }
      // Managed enabledPlugins entries, true or false, lock the name against inline copies.
      if (managedPluginNames.has(pluginNameKey(prefix))) continue;
      names.add(pluginNameKey(prefix));
      roots.push(...(yield* pluginSkillRoots(installPath, "user", prefix, manifest)));
    }
  }
  return { roots, names };
});

const discoverPluginSkillRoots = Effect.fn("discoverPluginSkillRoots")(function* (
  configDirPath: string,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  inlinePluginNames: ReadonlySet<string>,
  syncedBucket: string | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const pluginDirectory = claudeEnvValue(environment, "CLAUDE_CODE_PLUGIN_CACHE_DIR", isWindows);
  const pluginsPath = pluginDirectory
    ? path.resolve(cwd ?? ".", expandHomePath(pluginDirectory, home))
    : path.join(configDirPath, "plugins");
  const installed = yield* fileSystem
    .readFileString(path.join(pluginsPath, "installed_plugins.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
      Effect.orElseSucceed(() => undefined),
    );
  const roots: Array<ClaudeSkillRoot> = [];
  // An enabled inline plugin replaces installed and synced plugins of the same name.
  const claimedPluginNames = new Set(inlinePluginNames);
  // The CLI's process.cwd() resolves symlinks; registry projectPath values remain lexical.
  const workspace =
    cwd === undefined
      ? undefined
      : yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  // Install records repeat project paths, often hundreds of times per discovery.
  const projectRepositoryRoots = new Map<string, string | undefined>();
  const repositoryRoot =
    workspace === undefined ? undefined : yield* findPluginRepositoryRoot(workspace);
  const knownMarketplaces = yield* fileSystem
    .readFileString(path.join(pluginsPath, "known_marketplaces.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(KnownMarketplaces)),
      Effect.orElseSucceed((): Record<string, unknown> => ({})),
    );
  const marketplaceEntries = new Map<string, ReadonlyArray<unknown>>();
  // Claude applies an entry's skills list only when the entry's source is the marketplace root.
  const readRootEntrySkills = Effect.fnUntraced(function* (marketplace: string, plugin: string) {
    if (!marketplaceEntries.has(marketplace)) {
      const location = Option.getOrUndefined(
        decodeKnownMarketplace(knownMarketplaces[marketplace]),
      )?.installLocation;
      const manifest =
        location === undefined
          ? undefined
          : yield* fileSystem
              .readFileString(path.join(location, ".claude-plugin", "marketplace.json"))
              .pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(MarketplaceManifest)),
                Effect.orElseSucceed(() => undefined),
              );
      marketplaceEntries.set(marketplace, manifest?.plugins ?? []);
    }
    const entry = (marketplaceEntries.get(marketplace) ?? [])
      .flatMap((candidate) => Option.toArray(decodeMarketplaceEntry(candidate)))
      .find((candidate) => candidate.name === plugin);
    if (
      entry?.skills === undefined ||
      typeof entry.source !== "string" ||
      !entry.source.split(/[\\/]/).every((segment) => segment === "" || segment === ".")
    ) {
      return undefined;
    }
    return typeof entry.skills === "string" ? [entry.skills] : entry.skills;
  });

  for (const [key, entries] of Object.entries(installed?.plugins ?? {}).sort()) {
    if (enabledPlugins.get(key) !== true) continue;
    const applicable = yield* Effect.filter(
      entries.flatMap((entry) => Option.toArray(decodeInstalledPlugin(entry))),
      (record) =>
        Effect.gen(function* () {
          if (record.scope === "user" || record.scope === "managed") return true;
          if (record.projectPath === undefined || workspace === undefined) return false;
          const projectPath = path.resolve(record.projectPath);
          if (projectPath === workspace) return true;
          if (repositoryRoot === undefined) return false;
          if (!projectRepositoryRoots.has(projectPath)) {
            projectRepositoryRoots.set(projectPath, yield* findPluginRepositoryRoot(projectPath));
          }
          return projectRepositoryRoots.get(projectPath) === repositoryRoot;
        }),
    );
    // The native loader keeps registry order, preferring the first install that exists.
    const existing = yield* Effect.findFirst(applicable, (record) =>
      fileSystem
        .exists(path.resolve(cwd ?? ".", record.installPath))
        .pipe(Effect.orElseSucceed(() => false)),
    );
    const install = Option.getOrElse(existing, () => applicable[0]);
    if (!install) continue;
    const scope = install.scope === "user" || install.scope === "managed" ? "user" : "project";
    const installPath = path.resolve(cwd ?? ".", install.installPath);
    const manifest = yield* readPluginManifest(installPath);
    const prefix = manifest?.name ?? key.split("@")[0];
    if (!prefix || inlinePluginNames.has(pluginNameKey(prefix))) continue;
    // A registry record whose install is gone loads nothing and claims no namespace.
    if (Option.isSome(existing)) claimedPluginNames.add(pluginNameKey(prefix));
    const separator = key.lastIndexOf("@");
    const entrySkills =
      separator > 0
        ? yield* readRootEntrySkills(key.slice(separator + 1), key.slice(0, separator))
        : undefined;
    roots.push(...(yield* pluginSkillRoots(installPath, scope, prefix, manifest, entrySkills)));
  }
  if (syncedBucket === undefined) return roots;

  const syncedPath = path.join(configDirPath, "plugins", "synced");
  const bucketPath = path.join(syncedPath, syncedBucket);
  const disabledSyncedPlugins = new Set(
    [...enabledPlugins].flatMap(([pluginKey, enabled]) =>
      !enabled && pluginKey.endsWith("@synced") ? [pluginNameKey(pluginKey.slice(0, -7))] : [],
    ),
  );
  const hasBucketMarker = yield* fileSystem
    .exists(path.join(syncedPath, `.bucket-${syncedBucket}`))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasBucketMarker) return roots;
  const synced = yield* fileSystem.readFileString(path.join(bucketPath, "manifest.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SyncedPlugins)),
    Effect.orElseSucceed(() => undefined),
  );
  for (const row of synced?.plugins ?? []) {
    const plugin = Option.getOrUndefined(decodeSyncedPlugin(row));
    const directoryName = plugin === undefined ? "" : syncedPluginDirectoryName(plugin.name);
    if (!plugin || !directoryName || directoryName.startsWith(".")) continue;
    const generation = plugin.generation;
    const pluginPath = path.join(
      bucketPath,
      generation !== undefined && Number.isInteger(generation) && generation >= 2
        ? `${directoryName}~g${generation}`
        : directoryName,
    );
    const manifest = yield* readPluginManifest(pluginPath);
    const prefix = manifest?.name ?? directoryName;
    // An installed plugin of the same name, then the first synced row, holds the namespace.
    const key = pluginNameKey(prefix);
    if (claimedPluginNames.has(key) || disabledSyncedPlugins.has(key)) continue;
    claimedPluginNames.add(key);
    roots.push(...(yield* pluginSkillRoots(pluginPath, "user", prefix, manifest)));
  }
  return roots;
});

const SYNCED_SKILL_PREFIX = "anthropic-skills";

const discoverSyncedSkillRoot = Effect.fn("discoverSyncedSkillRoot")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bucket = yield* resolveSyncedPluginBucket(config, configDirPath, environment);
  if (bucket === undefined) return [];
  const syncedPath = path.join(configDirPath, "skills", "synced");
  const hasBucketMarker = yield* fileSystem
    .exists(path.join(syncedPath, `.bucket-${bucket}`))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasBucketMarker) return [];
  return [
    {
      directory: path.join(syncedPath, bucket),
      scope: "user" as const,
      prefix: SYNCED_SKILL_PREFIX,
      synced: true,
    },
  ];
});

export function resolveOsAccountHomeDirectory(): string | undefined {
  try {
    const homeDir = NodeOS.userInfo().homedir.trim();
    return homeDir.length > 0 ? homeDir : undefined;
  } catch {
    return undefined;
  }
}

export function claudeEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  isWindows: boolean,
): string | undefined {
  if (!isWindows) return env[name];
  const target = name.toUpperCase();
  const matched = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === target);
  return matched === undefined ? undefined : env[matched];
}

export function claudeEffectiveHomeDirectory(
  environment: Readonly<Record<string, string | undefined>> | undefined,
  fallbackHome: string,
  isWindows: boolean,
): string {
  if (environment === undefined) return fallbackHome;
  const homeKey = isWindows ? "USERPROFILE" : "HOME";
  const envHome = claudeEnvValue(environment, homeKey, isWindows)?.trim();
  return envHome && envHome.length > 0 ? envHome : fallbackHome;
}

const resolveClaudeConfigDirPath = Effect.fn("resolveClaudeConfigDirPath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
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
  // Match the spawned CLI: preserve a literal ~ and resolve relative config against workspace cwd.
  const environmentConfigDir =
    claudeEnvValue(environment, "CLAUDE_CONFIG_DIR", isWindows)?.trim() ?? "";
  if (environmentConfigDir.length > 0) {
    if (isWindows) {
      return anchorResolvedExecutablePath(environmentConfigDir, "win32", cwd);
    }
    return cwd ? path.resolve(cwd, environmentConfigDir) : path.resolve(environmentConfigDir);
  }
  const isCwdDependentHome = isWindows
    ? !/^[a-zA-Z]:[\\/]/.test(effectiveHome) && !/^[\\/]{2}/.test(effectiveHome)
    : !effectiveHome.startsWith("/");
  if (isCwdDependentHome) {
    if (isWindows) {
      return NodePath.win32.join(
        anchorResolvedExecutablePath(effectiveHome, "win32", cwd),
        ".claude",
      );
    }
    return cwd
      ? path.resolve(cwd, effectiveHome, ".claude")
      : path.resolve(effectiveHome, ".claude");
  }
  return path.join(effectiveHome, ".claude");
});

type ClaudeSettingsEnvValues = {
  ANTHROPIC_BASE_URL?: string;
  CLAUDE_CODE_ENTRYPOINT?: string;
  CLAUDE_CODE_PLUGIN_DIRS?: string;
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY?: unknown;
  CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS?: unknown;
};

const decodeRawSettingsEnv = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

export interface ClaudeSettingsEnvReadResult {
  readonly env: ClaudeSettingsEnvValues;
  /** False when any existing settings file was non-regular, oversized, unreadable, or malformed. */
  readonly complete: boolean;
}

/**
 * The `env` values T3 Code reads from Claude's settings; later layers win
 * (`managed > --settings > local > project > user`), using bounded regular-file reads and
 * reporting whether all existing settings files were read cleanly.
 */
export const readClaudeSettingsEnvWithStatus = Effect.fn("readClaudeSettingsEnvWithStatus")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    cwd: string | undefined,
    environment: NodeJS.ProcessEnv,
    includeProjectSettings = false,
    launchSettingsEnv?: Readonly<Record<string, unknown>>,
    settingSources?: ReadonlyArray<ClaudeSettingSource>,
  ): Effect.fn.Return<ClaudeSettingsEnvReadResult, never, FileSystem.FileSystem | Path.Path> {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const effectiveSources = settingSources ?? DEFAULT_CLAUDE_SETTING_SOURCES;
    const includeUser = effectiveSources.includes("user");
    const includeProject = includeProjectSettings && effectiveSources.includes("project");
    const includeLocal = includeProjectSettings && effectiveSources.includes("local");
    const profileDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
    const configDirPath = includeUser ? profileDirPath : undefined;
    const projectCwd = includeProject || includeLocal ? cwd : undefined;
    const localSettingsDir =
      includeLocal && projectCwd !== undefined
        ? yield* claudeLocalSettingsDirectory(projectCwd)
        : undefined;
    const settingsEnv: ClaudeSettingsEnvValues = {};
    let complete = localSettingsDir !== undefined || !includeLocal || projectCwd === undefined;
    const applyEnvRecord = (envRecord: Readonly<Record<string, unknown>>) => {
      for (const [rawKey, value] of Object.entries(envRecord)) {
        const key = isWindows ? rawKey.toUpperCase() : rawKey;
        if (
          key === "ANTHROPIC_BASE_URL" ||
          key === "CLAUDE_CODE_ENTRYPOINT" ||
          key === "CLAUDE_CODE_PLUGIN_DIRS"
        ) {
          if (typeof value === "string") {
            settingsEnv[key] = value;
          }
        } else if (
          key === "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY" ||
          key === "CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS"
        ) {
          settingsEnv[key] = value;
        }
      }
    };
    const applySettingsFile = Effect.fnUntraced(function* (settingsPath: string) {
      const fileRead = yield* Effect.promise(() =>
        readBoundedRegularFileDetailed(settingsPath, MAX_CLAUDE_SETTINGS_FILE_BYTES),
      );
      if (fileRead.status === "not-found") return;
      if (fileRead.status !== "ok") {
        complete = false;
        return;
      }
      const parsed = yield* decodeRawSettingsEnv(fileRead.content).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (parsed === undefined) {
        complete = false;
        return;
      }
      if (parsed.env === undefined) return;
      applyEnvRecord(parsed.env);
    });
    const root =
      localSettingsDir !== undefined && localSettingsDir !== projectCwd
        ? localSettingsDir
        : undefined;
    const nonManagedPaths = [
      ...(configDirPath ? [path.join(configDirPath, "settings.json")] : []),
      ...(includeProject && projectCwd ? [path.join(projectCwd, ".claude", "settings.json")] : []),
      ...(includeLocal && projectCwd
        ? [path.join(projectCwd, ".claude", "settings.local.json")]
        : []),
      ...(includeLocal && root ? [path.join(root, ".claude", "settings.local.json")] : []),
    ];
    for (const settingsPath of nonManagedPaths) {
      yield* applySettingsFile(settingsPath);
    }
    if (launchSettingsEnv !== undefined) {
      applyEnvRecord(launchSettingsEnv);
    }
    // S360: Include server-managed `remote-settings.json` in the profile dir at managed precedence
    // so gateway discovery grace and managed env overrides apply even when `"user"` is excluded.
    yield* applySettingsFile(path.join(profileDirPath, "remote-settings.json"));
    for (const managedPath of yield* readClaudeManagedSettingsPaths(platform, environment)) {
      yield* applySettingsFile(managedPath);
    }
    return { env: settingsEnv, complete };
  },
);

/** The `env` values T3 Code reads from Claude's settings; later layers win (`managed > --settings > local > project > user`). */
export const readClaudeSettingsEnv = Effect.fn("readClaudeSettingsEnv")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
  includeProjectSettings = false,
  launchSettingsEnv?: Readonly<Record<string, unknown>>,
  settingSources?: ReadonlyArray<ClaudeSettingSource>,
): Effect.fn.Return<ClaudeSettingsEnvValues, never, FileSystem.FileSystem | Path.Path> {
  return (yield* readClaudeSettingsEnvWithStatus(
    config,
    cwd,
    environment,
    includeProjectSettings,
    launchSettingsEnv,
    settingSources,
  )).env;
});

const updateHashCanonicalJson = (hash: NodeCrypto.Hash, value: unknown): void => {
  type Frame =
    | { readonly kind: "value"; readonly value: unknown }
    | { readonly kind: "token"; readonly text: string };
  const stack: Array<Frame> = [{ kind: "value", value }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "token") {
      hash.update(frame.text);
      continue;
    }
    const current = frame.value;
    if (current === null || typeof current !== "object") {
      hash.update(JSON.stringify(current) ?? "undefined");
      continue;
    }
    if (Array.isArray(current)) {
      hash.update("[");
      stack.push({ kind: "token", text: "]" });
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push({ kind: "value", value: current[i] });
        if (i > 0) stack.push({ kind: "token", text: "," });
      }
      continue;
    }
    const record = current as Readonly<Record<string, unknown>>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    hash.update("{");
    stack.push({ kind: "token", text: "}" });
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i]!;
      stack.push({ kind: "value", value: record[key] });
      stack.push({ kind: "token", text: `${JSON.stringify(key)}:` });
      if (i > 0) stack.push({ kind: "token", text: "," });
    }
  }
};

/** Iteratively computes a canonical SHA-256 hex digest of decoded JSON without recursion. */
export const hashCanonicalJson = (value: unknown): string => {
  const hash = NodeCrypto.createHash("sha256");
  updateHashCanonicalJson(hash, value);
  return hash.digest("hex");
};

/**
 * Computes a SHA-256 digest of composer-catalog-affecting settings fields (`skillOverrides`,
 * `enabledPlugins`, `syncClaudeAiPlugins`, `syncClaudeAiSkills`, `maxEffortLevel`, `modelSettings`)
 * across all active Claude settings files without widening the model-route cache key.
 * Returns `undefined` if any existing file is non-regular, oversized, unreadable, or invalid JSON.
 */
export const readClaudeComposerCatalogSettingsDigest = Effect.fn(
  "readClaudeComposerCatalogSettingsDigest",
)(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
  settingSources?: ReadonlyArray<ClaudeSettingSource>,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const effectiveSources = settingSources ?? DEFAULT_CLAUDE_SETTING_SOURCES;
  const profileDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  const skillPaths = yield* resolveClaudeSkillSettingsPaths(
    profileDirPath,
    cwd,
    environment,
    effectiveSources,
  );
  // Also cover the main checkout's local settings (when `cwd` is inside a linked worktree) in
  // addition to the nearest worktree root shared with `readSkillSettings`.
  const mainCheckoutLocalRoot =
    cwd !== undefined && effectiveSources.includes("local")
      ? yield* claudeLocalSettingsDirectory(cwd)
      : undefined;
  if (
    cwd !== undefined &&
    effectiveSources.includes("local") &&
    mainCheckoutLocalRoot === undefined
  )
    return undefined;
  const allPaths = [
    ...skillPaths,
    ...(mainCheckoutLocalRoot !== undefined
      ? [path.join(mainCheckoutLocalRoot, ".claude", "settings.local.json")]
      : []),
    path.join(profileDirPath, "remote-settings.json"),
  ];
  const seen = new Set<string>();
  const hash = NodeCrypto.createHash("sha256");
  for (const settingsPath of allPaths) {
    if (seen.has(settingsPath)) continue;
    seen.add(settingsPath);
    const fileRead = yield* Effect.promise(() =>
      readBoundedRegularFileDetailed(settingsPath, MAX_CLAUDE_SETTINGS_FILE_BYTES),
    );
    if (fileRead.status === "not-found") {
      hash.update(`${settingsPath}\0absent\0`);
      continue;
    }
    if (fileRead.status !== "ok") {
      return undefined;
    }
    const parsed = yield* decodeSettingsRecord(fileRead.content).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (parsed === undefined) {
      return undefined;
    }
    hash.update(`${settingsPath}\0`);
    updateHashCanonicalJson(hash, {
      skillOverrides: parsed.skillOverrides,
      enabledPlugins: parsed.enabledPlugins,
      syncClaudeAiPlugins: parsed.syncClaudeAiPlugins,
      syncClaudeAiSkills: parsed.syncClaudeAiSkills,
      maxEffortLevel: parsed.maxEffortLevel,
      modelSettings: parsed.modelSettings,
    });
    hash.update("\0");
  }
  return hash.digest("hex");
});

const decodeSettingsRecord = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Claude's user settings file as written; undefined when it is missing or not a JSON object. */
export const readClaudeUserSettings = Effect.fn("readClaudeUserSettings")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Record<string, unknown> | undefined, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  const fileRead = yield* Effect.promise(() =>
    readBoundedRegularFileDetailed(
      path.join(configDirPath, "settings.json"),
      MAX_CLAUDE_SETTINGS_FILE_BYTES,
    ),
  );
  if (fileRead.status !== "ok") return undefined;
  return yield* decodeSettingsRecord(fileRead.content).pipe(Effect.orElseSucceed(() => undefined));
});

/** The host of an `ANTHROPIC_BASE_URL` that is not Anthropic's own API. */
export function customClaudeApiEndpointHost(baseUrl: string | undefined): string | undefined {
  const endpoint = URL.parse(baseUrl?.trim() ?? "");
  return endpoint !== null &&
    (endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
    endpoint.hostname !== "" &&
    endpoint.hostname !== "api.anthropic.com"
    ? endpoint.hostname
    : undefined;
}

// Claude's --add-dir is repeatable and variadic; parseCliArgs keeps only one value.
export function claudeLaunchArgDirectories(launchArgs?: string): ReadonlyArray<string> {
  const directories: string[] = [];
  let collecting = false;
  for (const token of tokenizeCliArgs(launchArgs)) {
    if (token === "--") break;
    if (token === "--add-dir") {
      collecting = true;
    } else if (token.startsWith("--add-dir=")) {
      directories.push(token.slice("--add-dir=".length));
      collecting = false;
    } else if (token.startsWith("-")) {
      collecting = false;
    } else if (collecting) {
      directories.push(token);
    }
  }
  return directories;
}

// The Claude CLI takes the next token as this flag's value even when it starts with `--`.
export const claudeLaunchArgParseOptions = { valueFlags: ["append-system-prompt"] };

export type ClaudeSettingSource = "user" | "project" | "local";
export const DEFAULT_CLAUDE_SETTING_SOURCES: ReadonlyArray<ClaudeSettingSource> = [
  "user",
  "project",
  "local",
];
const CLAUDE_SETTING_SOURCE_SET: ReadonlySet<string> = new Set(DEFAULT_CLAUDE_SETTING_SOURCES);

/**
 * Parses `--setting-sources` from `launchArgs` when present.
 * Returns `undefined` when the flag is absent (so callers keep all default sources).
 */
export function resolveClaudeLaunchArgSettingSources(
  launchArgs?: string,
): ReadonlyArray<ClaudeSettingSource> | undefined {
  if (!launchArgs) return undefined;
  const raw = parseCliArgs(launchArgs, claudeLaunchArgParseOptions).flags["setting-sources"];
  if (typeof raw !== "string") return undefined;
  const sources: Array<ClaudeSettingSource> = [];
  for (const part of raw.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (
      CLAUDE_SETTING_SOURCE_SET.has(normalized) &&
      !sources.includes(normalized as ClaudeSettingSource)
    ) {
      sources.push(normalized as ClaudeSettingSource);
    }
  }
  return sources;
}

export const MAX_CLAUDE_SETTINGS_FILE_BYTES = 1024 * 1024;

export type ClaudeLaunchArgSettingsReadResult =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly settings: Record<string, unknown> }
  | { readonly status: "invalid" };

/**
 * Reads `--settings` in `launchArgs` (inline JSON or file path), distinguishing an absent flag
 * from an unreadable, missing, or malformed explicit settings value.
 */
export const readClaudeLaunchArgSettingsStatus = Effect.fn("readClaudeLaunchArgSettingsStatus")(
  function* (
    launchArgs: string | undefined,
    cwd: string | undefined,
    environment: NodeJS.ProcessEnv,
  ): Effect.fn.Return<ClaudeLaunchArgSettingsReadResult, never, FileSystem.FileSystem | Path.Path> {
    if (!launchArgs) return { status: "absent" };
    const raw = parseCliArgs(launchArgs, claudeLaunchArgParseOptions).flags.settings;
    if (raw === undefined) return { status: "absent" };
    const trimmed = raw?.trim() ?? "";
    if (trimmed.length === 0) return { status: "invalid" };
    if (trimmed.startsWith("{")) {
      return yield* decodeSettingsRecord(trimmed).pipe(
        Effect.map((parsed): ClaudeLaunchArgSettingsReadResult =>
          hasValidClaudeSettingsShape(parsed)
            ? { status: "ok", settings: parsed }
            : { status: "invalid" },
        ),
        Effect.orElseSucceed((): ClaudeLaunchArgSettingsReadResult => ({ status: "invalid" })),
      );
    }
    const path = yield* Path.Path;
    const isWindows = (yield* HostProcess.Platform) === "win32";
    const effectiveHome = claudeEffectiveHomeDirectory(
      environment,
      yield* HostProcess.HomeDirectory,
      isWindows,
    );
    const expandedFile = expandHomePath(trimmed, effectiveHome);
    const filePath = path.resolve(cwd ?? ".", expandedFile);
    const fileRead = yield* Effect.promise(() =>
      readBoundedRegularFileDetailed(filePath, MAX_CLAUDE_SETTINGS_FILE_BYTES),
    );
    if (fileRead.status !== "ok") return { status: "invalid" };
    return yield* decodeSettingsRecord(fileRead.content).pipe(
      Effect.map((parsed): ClaudeLaunchArgSettingsReadResult =>
        hasValidClaudeSettingsShape(parsed)
          ? { status: "ok", settings: parsed }
          : { status: "invalid" },
      ),
      Effect.orElseSucceed((): ClaudeLaunchArgSettingsReadResult => ({ status: "invalid" })),
    );
  },
);

/**
 * Best-effort reader for `--settings` in `launchArgs` (inline JSON or file path), used by status
 * checks and host capability probes so `--settings`-configured gateways/policies match turns.
 */
export const readClaudeLaunchArgSettingsOrUndefined = Effect.fn(
  "readClaudeLaunchArgSettingsOrUndefined",
)(function* (
  launchArgs: string | undefined,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Record<string, unknown> | undefined, never, FileSystem.FileSystem | Path.Path> {
  const result = yield* readClaudeLaunchArgSettingsStatus(launchArgs, cwd, environment);
  return result.status === "ok" ? result.settings : undefined;
});

export function hasValidClaudeSettingsShape(record: Readonly<Record<string, unknown>>): boolean {
  const isOptionalPlainObject = (value: unknown): boolean =>
    value === undefined || (value !== null && typeof value === "object" && !Array.isArray(value));
  return isOptionalPlainObject(record.env) && isOptionalPlainObject(record.modelOverrides);
}

// Claude's --plugin-dir is repeatable; parseCliArgs keeps only the last one.
export function claudeLaunchArgPluginDirectories(launchArgs?: string): ReadonlyArray<string> {
  const tokens = tokenizeCliArgs(launchArgs);
  const directories: string[] = [];
  for (let index = 0; index < tokens.length && tokens[index] !== "--"; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--") || token.includes("=")) {
      if (token.startsWith("--plugin-dir=")) directories.push(token.slice("--plugin-dir=".length));
      continue;
    }
    const next = tokens[index + 1];
    const takesNext =
      next !== undefined &&
      (!next.startsWith("--") || claudeLaunchArgParseOptions.valueFlags.includes(token.slice(2)));
    if (!takesNext) continue;
    if (token === "--plugin-dir") directories.push(next);
    index++;
  }
  return directories;
}

/** First name wins: managed skills, then user skills, then project skills. */
export const discoverClaudeSkills = Effect.fn("discoverClaudeSkills")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = environment ?? process.env;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, env, cwd);
  // S340: Respect `--setting-sources` and `--settings` when reading plugin/skill settings and
  // `CLAUDE_CODE_PLUGIN_DIRS` so the skill picker agrees with the Claude CLI.
  const settingSources =
    resolveClaudeLaunchArgSettingSources(config.launchArgs) ?? DEFAULT_CLAUDE_SETTING_SOURCES;
  const launchSettings = yield* readClaudeLaunchArgSettingsOrUndefined(config.launchArgs, cwd, env);
  const {
    skillOverrides,
    enabledPlugins,
    managedPluginNames,
    syncedPluginsHidden,
    syncedSkillsHidden,
  } = yield* readSkillSettings(configDirPath, cwd, env, settingSources, launchSettings);
  const managedDirectory = claudeManagedDirectory(path, yield* HostProcess.Platform, env);
  // Most installs have no synced folder; skip reading `.claude.json` for them.
  const hasSyncedPlugins =
    !syncedPluginsHidden &&
    (yield* fileSystem
      .exists(path.join(configDirPath, "plugins", "synced"))
      .pipe(Effect.orElseSucceed(() => false)));
  const syncedBucket = hasSyncedPlugins
    ? yield* resolveSyncedPluginBucket(config, configDirPath, env)
    : undefined;
  // Claude applies its settings `env` over the inherited environment.
  // S327 + S340: Read `CLAUDE_CODE_PLUGIN_DIRS` from enabled settings sources (including project,
  // local, `--settings`, and managed) case-insensitively on Windows.
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const launchSettingsEnv =
    launchSettings?.env !== undefined &&
    typeof launchSettings.env === "object" &&
    launchSettings.env !== null &&
    !Array.isArray(launchSettings.env)
      ? (launchSettings.env as Readonly<Record<string, unknown>>)
      : undefined;
  const inlinePluginDirectories =
    (yield* readClaudeSettingsEnv(config, cwd, env, true, launchSettingsEnv, settingSources))
      .CLAUDE_CODE_PLUGIN_DIRS ?? claudeEnvValue(env, "CLAUDE_CODE_PLUGIN_DIRS", isWindows);
  const inlinePlugins = yield* discoverInlinePluginSkillRoots(
    claudeLaunchArgPluginDirectories(config.launchArgs),
    inlinePluginDirectories,
    cwd,
    enabledPlugins,
    managedPluginNames,
  );

  const roots: ReadonlyArray<ClaudeSkillRoot> = [
    ...(managedDirectory
      ? [{ directory: path.join(managedDirectory, ".claude", "skills"), scope: "user" as const }]
      : []),
    { directory: path.join(configDirPath, "skills"), scope: "user" },
    ...(cwd ? [{ directory: path.join(cwd, ".claude", "skills"), scope: "project" as const }] : []),
    ...claudeLaunchArgDirectories(config.launchArgs)
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => ({
        directory: path.join(path.resolve(cwd ?? ".", directory), ".claude", "skills"),
        scope: "project" as const,
      })),
    // Ahead of plugins: Claude Code reserves `anthropic-skills:` names for synced skills.
    ...(syncedSkillsHidden ? [] : yield* discoverSyncedSkillRoot(config, configDirPath, env)),
    ...inlinePlugins.roots,
    ...(yield* discoverPluginSkillRoots(
      configDirPath,
      cwd,
      enabledPlugins,
      inlinePlugins.names,
      syncedBucket,
      env,
    )),
  ];

  const skillsByName = new Map<string, ServerProviderSkill>();
  for (const root of roots) {
    const singleSkill =
      root.prefix !== undefined &&
      (yield* fileSystem
        .exists(path.join(root.directory, "SKILL.md"))
        .pipe(Effect.orElseSucceed(() => false)));
    const entries = singleSkill
      ? [path.basename(root.directory)]
      : yield* fileSystem
          .readDirectory(root.directory)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

    for (const entry of [...entries].sort()) {
      const skillPath = singleSkill
        ? path.join(root.directory, "SKILL.md")
        : path.join(root.directory, entry, "SKILL.md");
      const contents = yield* fileSystem
        .readFileString(skillPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (contents === undefined) {
        continue;
      }

      const frontmatter = parseSkillFrontmatter(contents);
      if (frontmatter.kind === "malformed") {
        continue;
      }

      const directoryName = entry.trim();
      if (!directoryName) continue;
      let name = directoryName;
      if (!root.prefix) {
        // Claude Code refuses local skills that claim the synced namespace by folder or name.
        const names = [directoryName, frontmatter.kind === "parsed" ? frontmatter.name : undefined];
        const reserved = (n?: string) =>
          n?.toLowerCase() === SYNCED_SKILL_PREFIX ||
          n?.toLowerCase().startsWith(`${SYNCED_SKILL_PREFIX}:`);
        if (names.some(reserved)) continue;
      } else {
        // Native folder skills use their folder; only a single SKILL.md uses its name field.
        const declaredName = singleSkill && frontmatter.kind === "parsed" ? frontmatter.name : "";
        const unprefixedName = declaredName?.startsWith(`${root.prefix}:`)
          ? declaredName.slice(root.prefix.length + 1)
          : declaredName;
        name = `${root.prefix}:${root.synced ? entry : (unprefixedName || entry).replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        // Advertise only exact native names the shared composer grammar can invoke.
        const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
        if (mention?.[2] !== name) continue;
      }

      if (skillsByName.has(name)) {
        continue;
      }

      // Plugin skills ignore skillOverrides; synced skills honor their prefixed or bare name.
      const override = !root.prefix
        ? skillOverrides.get(name)
        : root.synced
          ? (skillOverrides.get(name) ?? skillOverrides.get(directoryName))
          : undefined;
      const userInvocationOnly =
        (frontmatter.kind === "parsed" && frontmatter.userInvocationOnly === true) ||
        override?.userInvocationOnly === true;
      skillsByName.set(name, {
        name,
        path: skillPath,
        enabled: override?.enabled ?? true,
        scope: root.scope,
        ...(frontmatter.kind === "parsed" && frontmatter.description
          ? { description: frontmatter.description }
          : {}),
        ...(userInvocationOnly ? { userInvocationOnly: true } : {}),
        ...(frontmatter.kind === "parsed" && frontmatter.userInvocable === false
          ? { userInvocable: false }
          : {}),
      });
    }
  }

  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});
