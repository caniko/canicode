// @effect-diagnostics nodeBuiltinImport:off -- Private 0600 settings temp files use async interruptible open/unlink.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { SettingSource, Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeSettings, TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import {
  anchorResolvedExecutablePath,
  applyWindowsPathExtTransform,
  inspectPosixEnvNodeShebang,
  npmShimExecutableAsync,
  readWindowsNpmNodeShim,
  resolveNativeHostInterpreter,
  resolvePhysicalDirectoryPath,
  resolveSpawnCommand,
  SpawnExecutableResolution,
} from "@t3tools/shared/shell";
import { deepMerge } from "@t3tools/shared/Struct";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  findUnavailableClaudeContextWindow,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeCatalogModel,
  resolveClaudeModelSlug,
  scopeClaudeModelCatalog,
} from "../provider/ClaudeModelCatalog.ts";
import {
  anchorClaudeHomePath,
  anchorClaudeProfileEnvironment,
  claudeEnvValue,
  claudeUnwoundHomeDirectory,
  hasClaudeManagedMcpConfig,
  isCwdDependentClaudePath,
  makeClaudeEnvironment,
} from "../provider/Drivers/ClaudeHome.ts";
import {
  readClaudeUserSettings,
  resolveClaudeLaunchArgSettingSources,
} from "../provider/Drivers/ClaudeSkills.ts";
import { readClaudeLaunchArgSettings } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";

const CLAUDE_TIMEOUT_MS = 180_000;
/** `--tools` takes bare names; patterns go in the allow list. */
const CLAUDE_INVESTIGATION_TOOLS = "Read,Grep,Glob,Bash";
/** In dontAsk mode every call outside this list, Bash included, is refused; investigationSettings keeps settings from adding to it. */
const CLAUDE_INVESTIGATION_ALLOWED = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
].join(",");
// Denies override allows; block git --output/-o because allowed trailing args can otherwise write anywhere.
const CLAUDE_INVESTIGATION_DENIED = ["Bash(git * --output*)", "Bash(git * -o *)"].join(",");

/**
 * Settings for an investigation, which runs with `--setting-sources ""`: the user's settings file
 * and the launch argument's settings as Claude Code would merge them, keeping from `permissions`
 * only the deny rules. Allow rules, extra directories and a default mode would approve calls
 * beyond the investigation's own list.
 */
function investigationSettings(
  userSettings: Record<string, unknown> | undefined,
  launchArgSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const {
    permissions: _permissions,
    hooks: _hooks,
    ...settings
  } = deepMerge(userSettings ?? {}, launchArgSettings ?? {});
  const deny = [userSettings, launchArgSettings].flatMap((source) => {
    const permissions = source?.permissions;
    return Predicate.isObject(permissions) && Array.isArray(permissions.deny)
      ? permissions.deny
      : [];
  });
  return deny.length > 0 ? { ...settings, permissions: { deny: [...new Set(deny)] } } : settings;
}

const NO_SESSION_PERSISTENCE = "--no-session-persistence";
// Claude Code before 2.0.63 exits with this on stderr; those runs retry without the flag.
const NO_SESSION_PERSISTENCE_REJECTED = `error: unknown option '${NO_SESSION_PERSISTENCE}'`;
// Only a rejection of images as such marks a model text-only, not a size or count limit.
const IMAGES_UNSUPPORTED =
  /image[^\n]*(?:not support|unsupported)|(?:not support|unsupported)[^\n]*image/i;

const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
});
const ClaudeOutputMessage = Schema.Struct({
  type: Schema.String,
  structured_output: Schema.optionalKey(Schema.Unknown),
});
const isClaudeOutputEnvelope = Schema.is(ClaudeOutputEnvelope);

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutput = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([ClaudeOutputEnvelope, Schema.Array(ClaudeOutputMessage)])),
);

// Only `success` results carry `result`; error subtypes such as
// error_max_structured_output_retries report through `errors` instead.
const ClaudeErrorResult = Schema.Struct({
  is_error: Schema.Literal(true),
  result: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isClaudeErrorResult = Schema.is(ClaudeErrorResult);
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

// Claude reports JSON errors on stdout; stderr may contain only wrapper notices.
function claudeErrorResult(stdout: string): string | undefined {
  const output = Option.getOrUndefined(decodeJsonOption(stdout));
  const messages: ReadonlyArray<unknown> = Array.isArray(output) ? output : [output];
  return messages
    .filter(isClaudeErrorResult)
    .map((message) =>
      (
        message.result ??
        // error_during_execution mixes CLI telemetry into the list.
        message.errors?.filter((error) => !error.startsWith("[ede_diagnostic]")).join("\n") ??
        ""
      ).trim(),
    )
    .findLast((result) => result.length > 0);
}

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  modelCatalog: Effect.Effect<ClaudeModelCatalog> = Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
  routeModelCatalog: (
    catalog: ClaudeModelCatalog,
    cwd: string | null,
    launchSettings?: ClaudeSdkSettings,
    effectiveEnv?: Readonly<Record<string, string | undefined>>,
    settingSourcesOverride?: ReadonlyArray<SettingSource>,
    canLaunch?: Effect.Effect<boolean>,
  ) => Effect.Effect<ClaudeModelCatalog> = Effect.succeed,
  workspaceResolver?: TextGenerationOperations.WorkspaceResolver,
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  const resolveExecutable = yield* SpawnExecutableResolution;
  const rawClaudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const hostEnvironment = yield* HostProcess.Environment;
  // S297: When direnv unwinding removes a POSIX HOME from `environment`, fall back to the clean
  // OS-account home rather than raw `HostProcess.HomeDirectory` (which reflects pre-unwind env).
  const rawEffectiveHomeDirectory = claudeUnwoundHomeDirectory(
    hostEnvironment,
    rawClaudeEnvironment,
    yield* HostProcess.HomeDirectory,
    isWindows,
  );
  const effectiveHomeDirectory = isCwdDependentClaudePath(rawEffectiveHomeDirectory, isWindows)
    ? anchorClaudeHomePath(rawEffectiveHomeDirectory, platform, path)
    : rawEffectiveHomeDirectory;
  // Windows libuv repopulates omitted USERPROFILE / PATH from the parent process env even with
  // extendEnv: false; keep explicit values so unwound/cleared vars cannot leak back in.
  const claudeEnvironment: NodeJS.ProcessEnv = isWindows
    ? {
        ...rawClaudeEnvironment,
        ...(claudeEnvValue(rawClaudeEnvironment, "USERPROFILE", true) === undefined
          ? { USERPROFILE: effectiveHomeDirectory }
          : {}),
        ...(claudeEnvValue(rawClaudeEnvironment, "PATH", true) === undefined ? { PATH: "" } : {}),
      }
    : rawClaudeEnvironment;
  const scopedModelCatalog = modelCatalog.pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, claudeSettings.customModels)),
  );
  // Models that failed with images and then succeeded without them; later runs skip the image attempt.
  const textOnlyModels = new Set<string>();

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  const readImageBlocks = Effect.fn("readImageBlocks")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    const blocks: Array<{
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }> = [];
    for (const attachment of attachments ?? []) {
      if (attachment.type !== "image") continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!attachmentPath) continue;
      const bytes = yield* fileSystem
        .readFile(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (!bytes) continue;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
          data: Buffer.from(bytes).toString("base64"),
        },
      });
    }
    return blocks;
  });

  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    systemPrompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    investigate,
    attachments,
  }: TextGenerationOperations.Request<S>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"] | Scope.Scope
  > {
    // R67: Enforce one shared request deadline across directory preflight, model-route discovery,
    // temp settings/attachment I/O, and the Claude CLI subprocess so permits cannot be held past
    // `requestTimeoutMs`.
    const requestTimeoutMs = investigate?.timeoutMs ?? CLAUDE_TIMEOUT_MS;
    const requestDeadlineAtMs = (yield* Clock.currentTimeMillis) + requestTimeoutMs;
    const remainingBudgetMs = Effect.map(Clock.currentTimeMillis, (now) =>
      Math.max(0, requestDeadlineAtMs - now),
    );
    const withRemainingBudget = <A, E, R2>(
      effect: Effect.Effect<A, E, R2>,
      detail: string,
      maxMs?: number,
    ): Effect.Effect<A, E | TextGenerationError, R2> =>
      remainingBudgetMs.pipe(
        Effect.flatMap((remaining) => {
          const budget = maxMs === undefined ? remaining : Math.min(remaining, maxMs);
          if (budget <= 0) {
            return Effect.fail(new TextGenerationError({ operation, detail }));
          }
          return effect.pipe(
            Effect.timeoutOption(`${budget} millis`),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(new TextGenerationError({ operation, detail })),
                onSome: (value) => Effect.succeed(value),
              }),
            ),
          );
        }),
      );
    const isWindows = platform === "win32";
    const preflightCapMs = Math.min(requestTimeoutMs, 1_000);
    const workspace = workspaceResolver
      ? yield* withRemainingBudget(
          workspaceResolver({ operation, cwd, investigate }),
          "Timed out resolving workspace environment for Claude text generation.",
        )
      : undefined;
    // R48 + R64 + R67: Resolve `cwd` and (when distinct) `investigate.projectCwd` physically once
    // upfront so `--settings`, model-route discovery, and the spawned CLI all operate on the exact
    // same physical directory (preventing POSIX `symlink/..` lexical folding or mid-flight alias drift).
    const resolvedCwd = workspace
      ? workspace.cwd
      : yield* withRemainingBudget(
          resolvePhysicalDirectoryPath(cwd, isWindows).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
          "Timed out resolving working directory for Claude text generation.",
          preflightCapMs,
        );
    const physicalCwd = resolvedCwd ?? cwd;
    const rawProjectCwd = investigate?.projectCwd ?? cwd;
    const physicalProjectCwd =
      rawProjectCwd === cwd
        ? physicalCwd
        : ((yield* withRemainingBudget(
            resolvePhysicalDirectoryPath(rawProjectCwd, isWindows).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
            "Timed out resolving project directory for Claude text generation.",
            preflightCapMs,
          )) ?? rawProjectCwd);
    // One fixed folder: Claude Code keeps a ~/.claude/projects entry for every cwd it runs in.
    const titleDirectory = path.join(serverConfig.providerStatusCacheDir, "claude-title");
    const workingDirectory =
      operation === "generateThreadTitle"
        ? yield* withRemainingBudget(
            fileSystem.makeDirectory(titleDirectory, { recursive: true }).pipe(
              Effect.as(titleDirectory),
              Effect.mapError((cause) =>
                normalizeCliError("claude", operation, cause, "Failed to create title directory"),
              ),
            ),
            "Timed out creating title directory for Claude text generation.",
            preflightCapMs,
          )
        : physicalCwd;
    // Anchor review profiles at the trusted server cwd. Title generation runs in a cache cwd,
    // but must use the live project's profile.
    const effectiveEnvironment = investigate
      ? anchorClaudeProfileEnvironment({
          homePath: claudeSettings.homePath,
          environment: claudeEnvironment,
          cwd: undefined,
          fallbackHome: effectiveHomeDirectory,
          platform,
          path,
        })
      : operation === "generateThreadTitle"
        ? anchorClaudeProfileEnvironment({
            homePath: claudeSettings.homePath,
            environment: workspace?.environment ?? claudeEnvironment,
            cwd: physicalProjectCwd,
            fallbackHome: effectiveHomeDirectory,
            platform,
            path,
          })
        : (workspace?.environment ?? claudeEnvironment);
    const launchHomeDirectory = effectiveHomeDirectory;
    const launchArgSettings = yield* withRemainingBudget(
      readClaudeLaunchArgSettings({
        settings: claudeSettings,
        // The investigated checkout holds the change under review, not the user's files.
        cwd: physicalProjectCwd,
        fileSystem,
        path,
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, launchHomeDirectory),
        Effect.mapError(
          (cause) => new TextGenerationError({ operation, detail: cause.message, cause }),
        ),
      ),
      "Timed out reading Claude settings for text generation.",
      preflightCapMs,
    );
    const configuredSettingSources = resolveClaudeLaunchArgSettingSources(
      claudeSettings.launchArgs,
    );
    const childSettingSources = investigate ? ([] as const) : configuredSettingSources;
    let baseSettings = launchArgSettings;
    if (investigate) {
      const userSettings = yield* withRemainingBudget(
        readClaudeUserSettings(claudeSettings, undefined, effectiveEnvironment).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.HomeDirectory, launchHomeDirectory),
        ),
        "Timed out reading Claude user settings for investigation.",
        preflightCapMs,
      );
      baseSettings = investigationSettings(userSettings, launchArgSettings);
    }
    // R65 + R66 + R67 + R68: Share the remaining request budget across BOTH catalog initialization
    // AND model-route resolution so `scopedModelCatalog` cannot exceed the request deadline.
    const catalog = yield* withRemainingBudget(
      scopedModelCatalog.pipe(
        Effect.flatMap((baseCatalog) =>
          routeModelCatalog(
            baseCatalog,
            workingDirectory,
            baseSettings as ClaudeSdkSettings | undefined,
            effectiveEnvironment,
            investigate ? [] : undefined,
            workspace && Effect.isSuccess(workspace.verify),
          ),
        ),
      ),
      "Timed out resolving Claude model routes for text generation.",
    );
    const resolvedModelSelection = {
      ...modelSelection,
      model: resolveClaudeModelSlug(catalog, modelSelection.model),
    };
    const catalogEntry = resolveClaudeCatalogModel(catalog, resolvedModelSelection.model);
    if (
      catalog.unroutedBackendReason !== undefined &&
      catalogEntry !== undefined &&
      catalogEntry.model.isCustom !== true &&
      catalogEntry.apiModel === undefined
    ) {
      return yield* new TextGenerationError({
        operation,
        detail: `${catalog.unroutedBackendReason} Selected model "${resolvedModelSelection.model}" cannot be routed safely; specify an explicit backend model ID or fix the workspace backend probe.`,
      });
    }
    const unavailableContextWindow = findUnavailableClaudeContextWindow(
      catalog,
      resolvedModelSelection,
    );
    if (unavailableContextWindow !== undefined) {
      return yield* new TextGenerationError({
        operation,
        detail: `Selected model "${unavailableContextWindow.slug}" does not support context window "${unavailableContextWindow.requestedContextWindow}" on this backend/workspace; choose a supported context window.`,
      });
    }
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const caps = getClaudeCatalogModelCapabilities(catalog, resolvedModelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: resolvedModelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const rawEffortSelection = getModelSelectionStringOptionValue(resolvedModelSelection, "effort");
    const resolvedEffort = resolveClaudeCatalogEffort(
      catalog,
      resolvedModelSelection.model,
      rawEffortSelection,
    );
    const cliEffort = normalizeClaudeCatalogEffort(
      catalog,
      resolvedEffort,
      resolvedModelSelection.model,
    );
    const ultracode = findDescriptor("ultracode")?.currentValue;
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    // Only a chosen value; otherwise Claude Code's own default applies, as in chat turns.
    const thinking =
      thinkingDescriptor?.type === "boolean"
        ? getModelSelectionBooleanOptionValue(resolvedModelSelection, "thinking")
        : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const settings = {
      ...baseSettings,
      disableAllHooks: true,
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      ...(fastMode ? { fastMode: true } : {}),
      ...(typeof ultracode === "boolean" ? { ultracode } : {}),
    };
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );
    // The user's settings can hold credentials; a 0600 file keeps them out of the process list.
    // R68: Create and write asynchronously with an interruptible abort guard (instead of
    // `makeTempFileScoped`, whose Node acquire is uninterruptible) and unlink non-blockingly on
    // scope exit so a stalled TMPDIR cannot outlive the request deadline during acquire or cleanup.
    const settingsArgument = investigate
      ? yield* Effect.suspend(() => {
          let aborted = false;
          let createdPath: string | undefined;
          const abortCleanup = () => {
            aborted = true;
            if (createdPath !== undefined) {
              void NodeFSP.unlink(createdPath).catch(() => {});
            }
          };
          return withRemainingBudget(
            Effect.tryPromise({
              try: async () => {
                const filePath = path.join(
                  NodeOS.tmpdir(),
                  `t3code-claude-settings-${NodeCrypto.randomUUID()}.json`,
                );
                const handle = await NodeFSP.open(filePath, "wx", 0o600);
                createdPath = filePath;
                let wrote = false;
                try {
                  if (aborted) {
                    throw new Error("Timed out writing Claude CLI settings for investigation.");
                  }
                  await handle.writeFile(settingsJson, "utf8");
                  wrote = true;
                } finally {
                  await handle.close().catch(() => {});
                  if (!wrote || aborted) {
                    await NodeFSP.unlink(filePath).catch(() => {});
                  }
                }
                if (aborted) {
                  throw new Error("Timed out writing Claude CLI settings for investigation.");
                }
                return filePath;
              },
              catch: (cause) =>
                normalizeCliError(
                  "claude",
                  operation,
                  cause,
                  "Failed to write Claude CLI settings",
                ),
            }).pipe(Effect.onInterrupt(() => Effect.sync(abortCleanup))),
            "Timed out writing Claude CLI settings for investigation.",
          ).pipe(
            Effect.onError(() => Effect.sync(abortCleanup)),
            Effect.tap((filePath) =>
              Effect.addFinalizer(() =>
                Effect.sync(() => {
                  void NodeFSP.unlink(filePath).catch(() => {});
                }),
              ),
            ),
          );
        })
      : settingsJson;

    // `claude -p` accepts images only as content blocks of a stream-json user message.
    const apiModelId = resolveClaudeCatalogApiModelId(catalog, resolvedModelSelection);
    const imageBlocks = textOnlyModels.has(apiModelId)
      ? []
      : yield* withRemainingBudget(
          readImageBlocks(attachments),
          "Timed out reading image attachments for Claude text generation.",
        );
    const imageStdin =
      imageBlocks.length > 0
        ? `${yield* encodeJsonForOperation(
            operation,
            {
              type: "user",
              message: { role: "user", content: [{ type: "text", text: prompt }, ...imageBlocks] },
            },
            "Failed to encode Claude CLI input.",
          )}\n`
        : undefined;

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* (
      noSessionPersistence: boolean,
      withImages: boolean,
    ) {
      const streamJson = withImages && imageStdin !== undefined;
      const stdin = streamJson ? imageStdin : prompt;
      const managedMcpConfig = yield* hasClaudeManagedMcpConfig();
      const configuredCommand = expandHomePath(
        claudeSettings.binaryPath.trim() || "claude",
        effectiveHomeDirectory,
      );
      const isBareCommand = isWindows
        ? !configuredCommand.includes("\\") &&
          !configuredCommand.includes("/") &&
          !/^[a-zA-Z]:/.test(configuredCommand)
        : !configuredCommand.includes("/");
      let pinnedCommand: string;
      if (isBareCommand) {
        const resolved = yield* Effect.promise(async () =>
          resolveExecutable(configuredCommand, platform, claudeEnvironment),
        );
        if (resolved === undefined) {
          return yield* new TextGenerationError({
            operation,
            detail: `Command not found in host lookup PATH: ${configuredCommand}`,
          });
        }
        pinnedCommand = anchorResolvedExecutablePath(resolved, platform);
      } else {
        pinnedCommand = anchorResolvedExecutablePath(configuredCommand, platform);
      }
      const cliArgs = [
        "-p",
        ...(systemPrompt ? ["--system-prompt", systemPrompt] : []),
        ...(streamJson
          ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
          : ["--output-format", "json"]),
        "--json-schema",
        jsonSchemaStr,
        "--model",
        apiModelId,
        ...(cliEffort ? ["--effort", cliEffort] : []),
        "--settings",
        settingsArgument,
        ...(investigate
          ? [
              "--tools",
              CLAUDE_INVESTIGATION_TOOLS,
              "--allowedTools",
              CLAUDE_INVESTIGATION_ALLOWED,
              "--disallowedTools",
              CLAUDE_INVESTIGATION_DENIED,
            ]
          : ["--tools", ""]),
        ...(childSettingSources !== undefined
          ? ["--setting-sources", childSettingSources.join(",")]
          : []),
        "--disable-slash-commands",
        ...(noSessionPersistence ? [NO_SESSION_PERSISTENCE] : []),
        // managed-mcp.json already isolates servers and makes Claude reject this flag.
        ...(managedMcpConfig ? [] : ["--strict-mcp-config"]),
        "--permission-mode",
        "dontAsk",
      ];
      let pinnedArgs: ReadonlyArray<string> = cliArgs;
      let spawnEnvironment: NodeJS.ProcessEnv = effectiveEnvironment;
      if (isWindows) {
        const pathExtList = (
          claudeEnvValue(claudeEnvironment, "PATHEXT", true) ?? ".COM;.EXE;.BAT;.CMD"
        )
          .split(";")
          .map((ext) => ext.trim().toLowerCase())
          .filter((ext) => ext.startsWith(".") && ext.length > 1);
        const hasPathExt = pathExtList.some((ext) => pinnedCommand.toLowerCase().endsWith(ext));
        if (!isBareCommand && !hasPathExt) {
          const expandedExplicit = yield* Effect.promise(async () =>
            resolveExecutable(pinnedCommand, "win32", claudeEnvironment),
          );
          if (expandedExplicit !== undefined) {
            pinnedCommand = anchorResolvedExecutablePath(expandedExplicit, "win32");
          }
        }
        const nativeExe = yield* withRemainingBudget(
          Effect.promise(() => npmShimExecutableAsync(pinnedCommand)),
          "Timed out inspecting Windows Claude shim.",
          preflightCapMs,
        );
        if (nativeExe !== undefined) {
          pinnedCommand = anchorResolvedExecutablePath(nativeExe, "win32");
        } else {
          const nodeShim = yield* withRemainingBudget(
            Effect.promise(() => readWindowsNpmNodeShim(pinnedCommand)),
            "Timed out inspecting Windows Claude Node shim.",
            preflightCapMs,
          );
          if (nodeShim !== undefined) {
            if (nodeShim.stripJsFromPathExt) {
              spawnEnvironment = applyWindowsPathExtTransform(
                effectiveEnvironment,
                nodeShim.pathExtTrailingWhitespace,
              );
            }
            let pinnedNode: string;
            if (nodeShim.bundledNode !== undefined) {
              pinnedNode = anchorResolvedExecutablePath(nodeShim.bundledNode, "win32");
            } else {
              // S307: Filter Windows PATHEXT to native `.EXE`/`.COM` first so an earlier `.cmd`
              // shim cannot shadow a usable `node.exe`.
              const resolvedNativeNode = yield* withRemainingBudget(
                Effect.promise(async () =>
                  resolveNativeHostInterpreter(
                    nodeShim.nodeExecutable,
                    "win32",
                    claudeEnvironment,
                    resolveExecutable,
                  ),
                ),
                "Timed out resolving Windows Node interpreter.",
                preflightCapMs,
              );
              const resolvedNode =
                resolvedNativeNode ??
                (yield* withRemainingBudget(
                  Effect.promise(async () =>
                    resolveExecutable(nodeShim.nodeExecutable, "win32", claudeEnvironment),
                  ),
                  "Timed out resolving Windows Node interpreter.",
                  preflightCapMs,
                ));
              if (resolvedNode === undefined) {
                return yield* new TextGenerationError({
                  operation,
                  detail: `Command not found in host lookup PATH: ${nodeShim.nodeExecutable}`,
                });
              }
              pinnedNode = anchorResolvedExecutablePath(resolvedNode, "win32");
              if (/\.(?:cmd|bat)$/i.test(pinnedNode)) {
                const unwrappedNode = yield* withRemainingBudget(
                  Effect.promise(() => npmShimExecutableAsync(pinnedNode)),
                  "Timed out inspecting Windows Node shim.",
                  preflightCapMs,
                );
                if (unwrappedNode !== undefined) {
                  pinnedNode = anchorResolvedExecutablePath(unwrappedNode, "win32");
                }
              }
            }
            if (!/\.(?:exe|com)$/i.test(pinnedNode)) {
              return yield* new TextGenerationError({
                operation,
                detail: `Resolved Windows Node interpreter "${pinnedNode}" is not a native executable and cannot be safely host-pinned.`,
              });
            }
            pinnedCommand = pinnedNode;
            pinnedArgs = [nodeShim.scriptPath, ...cliArgs];
          } else if (/\.(?:cmd|bat)$/i.test(pinnedCommand)) {
            return yield* new TextGenerationError({
              operation,
              detail: `Unrecognized Windows batch wrapper "${pinnedCommand}" cannot be safely host-pinned.`,
            });
          }
        }
      } else {
        const hasRelativePosixPathEntry =
          effectiveEnvironment.PATH !== undefined &&
          effectiveEnvironment.PATH.split(":").some(
            (entry) => entry.length === 0 || !entry.startsWith("/"),
          );
        const pathDiffers = effectiveEnvironment.PATH !== claudeEnvironment.PATH;
        // Both explicit paths and host lookup hits have already been anchored above.
        const inspectTarget = pinnedCommand;
        const shebang = yield* Effect.promise(() =>
          inspectPosixEnvNodeShebang(inspectTarget, platform),
        );
        if (
          shebang.kind === "unsupported-env" &&
          (hasRelativePosixPathEntry || pathDiffers || shebang.cwdRelative === true)
        ) {
          return yield* new TextGenerationError({
            operation,
            detail: shebang.reason,
          });
        }
        if ((hasRelativePosixPathEntry || pathDiffers) && shebang.kind === "node") {
          const resolvedNode = yield* Effect.promise(() =>
            resolveNativeHostInterpreter("node", platform, claudeEnvironment, resolveExecutable),
          );
          if (resolvedNode === undefined) {
            return yield* new TextGenerationError({
              operation,
              detail: "Command not found in host lookup PATH: node",
            });
          }
          pinnedArgs = [...shebang.args, shebang.scriptPath ?? inspectTarget, ...cliArgs];
          pinnedCommand = resolvedNode;
        }
      }
      const spawnCommand = yield* resolveSpawnCommand(pinnedCommand, pinnedArgs, {
        env: claudeEnvironment,
      });
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: spawnEnvironment,
        extendEnv: false,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(stdin)),
        },
        forceKillAfter: "1 second",
      });

      if (workspace) yield* workspace.verify;
      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("claude", operation, cause, "Failed to read Claude CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      // stream-json prints one message per line and ends with the result message.
      return {
        stdout: streamJson ? (stdout.trim().split("\n").at(-1) ?? "") : stdout,
        stderr,
        exitCode,
      };
    });

    const runClaudeAttempt = (withImages: boolean) =>
      runClaudeCommand(true, withImages).pipe(
        Effect.filterOrElse(
          (result) =>
            result.exitCode === 0 || !result.stderr.includes(NO_SESSION_PERSISTENCE_REJECTED),
          () => runClaudeCommand(false, withImages),
        ),
      );

    const rawStdout = yield* runClaudeAttempt(true).pipe(
      // Text-only models (custom models behind Anthropic-compatible endpoints) reject image blocks.
      Effect.filterOrElse(
        (result) => result.exitCode === 0 || imageStdin === undefined,
        (imageResult) =>
          runClaudeAttempt(false).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                const imageFailure = `${imageResult.stdout}\n${imageResult.stderr}`;
                if (result.exitCode === 0 && IMAGES_UNSUPPORTED.test(imageFailure)) {
                  textOnlyModels.add(apiModelId);
                }
              }),
            ),
          ),
      ),
      Effect.flatMap(({ stdout, stderr, exitCode }) => {
        if (exitCode === 0) return Effect.succeed(stdout);
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail =
          claudeErrorResult(stdoutDetail) ??
          (stderrDetail.length > 0 ? stderrDetail : stdoutDetail);
        return Effect.fail(
          new TextGenerationError({
            operation,
            detail:
              detail.length > 0
                ? `Claude CLI command failed: ${detail}`
                : `Claude CLI command failed with code ${exitCode}.`,
          }),
        );
      }),
      Effect.scoped,
      (effect) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const worker = yield* restore(effect).pipe(Effect.forkDetach);
            // Only the worker waits for the spawner's termination grace and reaping.
            return yield* restore(Fiber.join(worker)).pipe(
              Effect.onInterrupt(() =>
                Fiber.interrupt(worker).pipe(Effect.forkDetach, Effect.asVoid),
              ),
            );
          }),
        ),
      (effect) => withRemainingBudget(effect, "Claude CLI request timed out."),
    );

    const output = yield* decodeClaudeOutput(rawStdout).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude CLI returned unexpected output format.",
              cause,
            }),
          ),
      }),
    );
    const envelope = isClaudeOutputEnvelope(output)
      ? output
      : output.findLast((message) => message.type === "result");

    const decodeOutput = Schema.decodeEffect(outputSchemaJson);
    return yield* decodeOutput(envelope?.structured_output).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Claude returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  });

  return TextGenerationOperations.fromRunner(
    "ClaudeTextGeneration",
    <S extends Schema.Top>(request: TextGenerationOperations.Request<S>) =>
      Effect.scoped(runClaudeJson(request)).pipe(
        Effect.provideService(HostProcess.HomeDirectory, effectiveHomeDirectory),
      ),
  );
});
