import { readCustomModelEntries } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { ThreadId } from "@t3tools/contracts";
import {
  isolatedDelegationRuntimeMode,
  isolationEfforts,
  type IsolationProfile,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { coordinatorRelay } from "./coordinatorRelay.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import {
  normalizeAcpRegistryCommands,
  normalizeAcpRegistryLiveConfiguration,
} from "@t3tools/provider-acp-registry/server/probe";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  mergeProviderInstanceEnvironment,
  providerInstanceEnvironmentOverrides,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { composeWorkspaceConsumerEnv } from "@t3tools/provider-core/server/workspaceEnvironment";

import { OhMyPiSettings } from "../settings.ts";
import {
  extractOmpBankedReset,
  extractOmpPlanApprovalElicitation,
  extractOmpProposedPlanMarkdown,
  extractOmpSubagentUpdate,
  makeOmpSubagentStopper,
  makeOmpSessionMetadataReader,
  makeOmpSubagentTranscriptReader,
  ompPromptFailure,
  OMP_BANKED_RESET,
  OMP_MODE_OPTION_ID,
  registerOmpAcpExtensions,
} from "./acp.ts";
import { makeAnsiFilter, type AnsiFilter } from "./ansi.ts";
import { extractOmpAskElicitationForm, isOmpAskToolCall } from "./ask.ts";
import { OHMYPI_DEFAULT_INSTANCE_ID, OHMYPI_DRIVER_KIND } from "./kind.ts";
import { toAcpRegistrySettings } from "./registrySettings.ts";
import {
  applyOmpPinnedProfileEffect,
  resolveOmpPinnedProfile,
  type OmpPinnedProfile,
} from "./sessionFiles.ts";
import { readOmpConfiguredMcpServers } from "./configuredMcpServers.ts";
import { OMP_SKILL_PREFIXES, rewriteOmpSkillMentions } from "./skills.ts";
import {
  materializeOmpStopExtension,
  T3_OMP_STOP_DIR_ENV,
  type OmpStopExtension,
} from "./stopExtension.ts";
import {
  materializeOmpAutoCompactionOffConfig,
  withOmpConfigOverlay,
  withOmpNativeSubagentsPolicy,
} from "./compactionOverlay.ts";
import { guardedRuntime, isolatedEnvironment, wireMcpSessions } from "./wireSession.ts";

export interface OhMyPiAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: OhMyPiSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly hostEnvironment?: NodeJS.ProcessEnv | undefined;
  readonly openWire?: ProviderHost.ProviderHost["Service"]["openAcpWire"];
  readonly instanceEnv?: NodeJS.ProcessEnv | undefined;
  readonly selfInvocation: SelfInvocation;
  /** When set, omp loads the extension that lets one subagent be cancelled on request. */
  readonly stopExtension?: OmpStopExtension;
  /** When set, omp loads this overlay, which turns its automatic compaction off. */
  readonly autoCompactionOff?: {
    readonly configPath: string;
    readonly platform: NodeJS.Platform;
  };
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
}

const selectedEffort = (selection: AcpAdapterV2RuntimeInput["modelSelection"]) =>
  selection?.options?.find(({ id }) => id === "thinking")?.value;

function ompEnvironmentValue(env: NodeJS.ProcessEnv, name: string, windows: boolean) {
  return windows
    ? env[
        Object.keys(env)
          .sort()
          .find((key) => key.toUpperCase() === name) ?? name
      ]
    : env[name];
}

function setOmpEnvironmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string,
  windows: boolean,
) {
  if (windows) {
    for (const key of Object.keys(env)) {
      if (key !== name && key.toUpperCase() === name) delete env[key];
    }
  }
  env[name] = value;
}

function reviewerGrant(csv: string, tiers: readonly string[]) {
  const efforts = csv.split(",");
  return efforts.includes("high") &&
    efforts.length === new Set(efforts).size &&
    efforts.every((effort) => tiers.includes(effort))
    ? efforts
    : undefined;
}

// Only service configuration can enable this profile, never a provider or workspace override.
function isolationProfile(
  env: NodeJS.ProcessEnv | undefined,
  fs: FileSystem.FileSystem,
  uid: number | undefined,
  scoped: boolean,
): Effect.Effect<IsolationProfile | undefined> {
  const launcher = scoped
    ? env?.CANICODE_OMP_SCOPED_LAUNCHER
    : env?.CANICODE_OMP_READ_ONLY_LAUNCHER;
  const root = scoped ? env?.CANICODE_OMP_SCOPED_ROOT : env?.CANICODE_OMP_READ_ONLY_ROOT;
  const readOnlyRoot = scoped ? env?.CANICODE_OMP_SCOPED_READ_ONLY_ROOT : undefined;
  const worktreeRoot = env?.CANICODE_OMP_WORKTREE_ROOT;
  if (
    !launcher ||
    !(
      scoped
        ? /^\/nix\/store\/[a-z0-9]{32}-omp-scoped\/bin\/omp-scoped$/
        : /^\/nix\/store\/[a-z0-9]{32}-omp-read-only\/bin\/omp-read-only$/
    ).test(launcher) ||
    !root?.startsWith("/") ||
    root === "/" ||
    root === "/tmp" ||
    (readOnlyRoot !== undefined &&
      (!readOnlyRoot.startsWith("/") || readOnlyRoot === "/" || readOnlyRoot === "/tmp")) ||
    uid === undefined
  )
    return Effect.undefined;
  const scopedGrant = scoped ? env?.CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS : undefined;
  const reviewerEfforts =
    scopedGrant === undefined
      ? undefined
      : reviewerGrant(scopedGrant, ["low", "medium", "high", "xhigh"]);
  // Older Neon launchers enforce low/high. Interactive model settings never grant access.
  const efforts = scoped
    ? ["medium", "high", "xhigh"]
    : env?.CANICODE_OMP_READ_ONLY_EFFORTS === undefined
      ? ["low", "high"]
      : reviewerGrant(env.CANICODE_OMP_READ_ONLY_EFFORTS, ["high", "xhigh"]);
  if (!efforts) return Effect.undefined;
  const privateSocket = Effect.fnUntraced(function* (name: string) {
    const socket = `/run/user/${uid}/fleetix-agent-proxy/${name}.sock`;
    const info = yield* fs.stat(socket);
    return (
      info.type === "Socket" &&
      Option.getOrUndefined(info.uid) === uid &&
      (info.mode & 0o7777) === 0o600 &&
      (yield* fs.realPath(socket)) === socket
    );
  });
  return Effect.gen(function* () {
    const executable = yield* fs.stat(launcher);
    if (
      !(yield* privateSocket(scoped ? "paperclip-omp" : "worker-google")) ||
      (yield* fs.realPath(root)) !== root ||
      (yield* fs.stat(root)).type !== "Directory" ||
      (yield* fs.realPath(launcher)) !== launcher ||
      executable.type !== "File" ||
      (executable.mode & 0o111) === 0 ||
      (readOnlyRoot !== undefined &&
        ((yield* fs.realPath(readOnlyRoot)) !== readOnlyRoot ||
          (yield* fs.stat(readOnlyRoot)).type !== "Directory" ||
          (root !== readOnlyRoot && !root.startsWith(`${readOnlyRoot}/`))))
    )
      return undefined;
    const privatePool = yield* Effect.gen(function* () {
      if (worktreeRoot === undefined) return true;
      if (
        !worktreeRoot.startsWith("/") ||
        worktreeRoot === "/" ||
        worktreeRoot === "/tmp" ||
        (yield* fs.realPath(worktreeRoot)) !== worktreeRoot
      )
        return false;
      const meta = yield* fs.stat(worktreeRoot);
      return (
        meta.type === "Directory" &&
        Option.getOrUndefined(meta.uid) === uid &&
        (meta.mode & 0o777) === 0o700
      );
    }).pipe(Effect.orElseSucceed(() => false));
    if (!privatePool && !scoped) return undefined;
    const canReview =
      privatePool &&
      (scopedGrant === undefined ||
        (reviewerEfforts !== undefined &&
          (yield* privateSocket("astra-reviewer").pipe(Effect.orElseSucceed(() => false)))));
    return {
      launcher,
      root,
      ...(readOnlyRoot !== undefined ? { readOnlyRoot } : {}),
      ...(canReview && worktreeRoot !== undefined ? { worktreeRoot } : {}),
      ...(!canReview ? { readOnlyDisabled: true as const } : {}),
      ...(canReview && reviewerEfforts ? { reviewerEfforts } : {}),
      model: scoped ? "openai-codex/gpt-6.3-astra" : "antigravity/gemini-4-neon",
      efforts,
      defaultEffort: "high",
    };
  }).pipe(Effect.orElseSucceed(() => undefined));
}

function makeOmpRuntime(
  options: OhMyPiAdapterV2Options,
  catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"],
  liveHostEnvironment: NodeJS.ProcessEnv,
  pinnedProfile: OmpPinnedProfile,
  path: Path.Path | undefined,
  fileSystem: FileSystem.FileSystem,
  platform: NodeJS.Platform,
  profile: Effect.Effect<IsolationProfile | undefined>,
  scopedProfile: Effect.Effect<IsolationProfile | undefined>,
  sessions: McpProviderSessions.McpProviderSessions["Service"],
) {
  const registrySettings = toAcpRegistrySettings(options.settings);
  const windows = platform === "win32";
  return (
    input: AcpAdapterV2RuntimeInput,
  ): Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  > =>
    Effect.gen(function* () {
      const { processEnvironment, workspaceEnvironmentDelta, ...runtimeInput } = input;
      const governed = liveHostEnvironment.CANICODE_POLICY_PACK !== undefined;
      const managed = governed || liveHostEnvironment.CANICODE_OMP_WIRE_PROFILE !== undefined;
      const sandbox = input.runtimePolicy.paperclipSandbox;
      const binding = input.runtimePolicy.isolatedDelegation;
      if (sandbox !== undefined || binding !== undefined) {
        const worker = binding && (yield* binding.scope ? scopedProfile : profile);
        const launcher = binding
          ? worker?.launcher
          : liveHostEnvironment.CANICODE_PAPERCLIP_SANDBOX;
        const authorized = binding
          ? sandbox === undefined &&
            worker !== undefined &&
            isolationEfforts(worker, !binding.scope?.mounts.length)?.includes(binding.effort) &&
            binding.launcher === launcher &&
            binding.threadId === input.threadId &&
            binding.cwd === input.cwd &&
            binding.instanceId === options.instanceId &&
            binding.model === worker.model &&
            binding.model === input.modelSelection?.model &&
            binding.effort === selectedEffort(input.modelSelection)
          : sandbox &&
            launcher &&
            /^\/nix\/store\/[a-z0-9]{32}-[\w.+-]+\/bin\/paperclip-omp$/.test(launcher);
        if (
          managed ||
          !authorized ||
          !launcher ||
          input.resumeSessionId !== undefined ||
          input.cwd !== input.runtimePolicy.cwd ||
          input.runtimePolicy.runtimeMode !==
            (binding ? isolatedDelegationRuntimeMode(binding) : "approval-required") ||
          input.runtimePolicy.disableNativeSubagents !== true ||
          input.runtimePolicy.requireExactModelSelection !== true ||
          input.extraRoots?.length ||
          input.mcpServers.length ||
          input.acpMcpServers?.length ||
          input.httpMcpServers?.length
        ) {
          return yield* new EffectAcpErrors.AcpSpawnError({
            command: binding ? (binding.scope ? "omp-scoped" : "omp-read-only") : "paperclip-omp",
            cause: `${binding ? "Isolated delegation" : "Paperclip"} requires a fresh, isolated provider launch.`,
          });
        }
        let relay = "-";
        const args = binding
          ? [input.cwd, binding.directoryId, binding.effort]
          : [sandbox!.permissions, sandbox!.authId, input.cwd];
        if (binding?.scope) {
          const { role, mounts } = binding.scope;
          if (role === "coordinator") {
            const session = yield* sessions.read(ThreadId.make(binding.threadId));
            if (!session?.scopedCoordinator || session.providerInstanceId !== options.instanceId)
              return yield* new EffectAcpErrors.AcpSpawnError({
                command: launcher,
                cause: "Missing scoped coordinator credential.",
              });
            relay = yield* coordinatorRelay(fileSystem, session).pipe(
              Effect.mapError(
                (cause) => new EffectAcpErrors.AcpSpawnError({ command: launcher, cause }),
              ),
            );
          }
          args.push(mounts.length ? role : "reviewer", relay);
          for (const mount of mounts) args.push(mount.path, mount.identity);
        }
        const context = yield* Layer.build(
          AcpSessionRuntime.layer({
            ...runtimeInput,
            ...(relay !== "-"
              ? {
                  httpMcpServers: [
                    {
                      type: "http" as const,
                      name: "t3-code",
                      url: "http://127.0.0.1:8318/mcp",
                      headers: [],
                    },
                  ],
                }
              : {}),
            ownDetachedProcessGroup: true,
            cancelBehavior: "wait-for-prompt",
            spawn: {
              command: launcher,
              args,
              cwd: "/",
              extendEnv: false,
              env: {},
            },
          }),
        );
        return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
          Effect.provide(context),
        );
      }
      const lookupEnv = composeWorkspaceConsumerEnv({
        kind: "provider",
        baseEnv: liveHostEnvironment,
        isWindows: windows,
        delta: {},
        ...(options.instanceEnv === undefined ? {} : { instanceEnv: options.instanceEnv }),
      }).env;
      const resolved = yield* catalog
        .resolve(registrySettings, input.cwd, lookupEnv)
        .pipe(
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpSpawnError({ command: options.settings.binaryPath, cause }),
          ),
        );
      const spawnError = (cause: unknown) =>
        new EffectAcpErrors.AcpSpawnError({ command: resolved.spawn.command, cause });
      const wire = managed
        ? yield* Effect.gen(function* () {
            if (
              !options.openWire ||
              !path ||
              input.resumeSessionId !== undefined ||
              input.runtimePolicy.sandboxPolicy != null ||
              input.runtimePolicy.approvalPolicy != null ||
              resolved.spawn.args.length !== 1 ||
              resolved.spawn.args[0] !== "acp"
            ) {
              return yield* spawnError("OMP wire: UNVERIFIED_CAPABILITY");
            }
            const { threadId, modelSelection } = input;
            const model = governed ? modelSelection?.model : undefined;
            if (
              !threadId ||
              (governed && (!model || !liveHostEnvironment.CANICODE_OMP_WIRE_PROFILE))
            ) {
              return yield* spawnError("OMP wire: UNVERIFIED_ROUTE");
            }
            const effort = selectedEffort(modelSelection);
            if (effort !== undefined && typeof effort !== "string") {
              return yield* spawnError("OMP wire: UNAUTHORIZED_EFFORT");
            }
            return yield* options
              .openWire({
                instanceId: options.instanceId,
                threadId,
                binary: resolved.spawn.command,
                runtimeMode: input.runtimePolicy.runtimeMode,
                ...(effort === undefined ? {} : { effort }),
                ...(model === undefined ? {} : { model }),
              })
              .pipe(Effect.mapError(spawnError));
          })
        : undefined;
      // OMP always resolves a local command: the catalog returns the inherited env unchanged.
      const env: NodeJS.ProcessEnv =
        wire && path
          ? yield* isolatedEnvironment(wire, liveHostEnvironment, path).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError(spawnError),
            )
          : composeWorkspaceConsumerEnv({
              kind: "provider",
              baseEnv: liveHostEnvironment,
              isWindows: windows,
              delta: workspaceEnvironmentDelta ?? {},
              ...(options.instanceEnv === undefined ? {} : { instanceEnv: options.instanceEnv }),
              ...(processEnvironment === undefined ? {} : { bridgeEnv: processEnvironment }),
            }).env;
      if (!wire) {
        // Antigravity caps headless OMP turns at 20 minutes even during progress.
        // Zero disables only the overall timer, not the inactivity guard.
        setOmpEnvironmentValue(env, "AGY_TURN_TIMEOUT_MIN", "0", windows);
        if (options.stopExtension !== undefined) {
          env[T3_OMP_STOP_DIR_ENV] = options.stopExtension.stopDir;
        }
        yield* applyOmpPinnedProfileEffect(env, pinnedProfile, path, fileSystem, windows);
      }
      if (!wire && options.autoCompactionOff !== undefined) {
        const { configPath, platform } = options.autoCompactionOff;
        const windows = platform === "win32";
        const existing = ompEnvironmentValue(env, "PI_CONFIG_FILES", windows);
        const overlay = withOmpConfigOverlay(existing, configPath, platform);
        setOmpEnvironmentValue(env, "PI_CONFIG_FILES", overlay, windows);
      }
      const configFiles = yield* withOmpNativeSubagentsPolicy(
        env.PI_CONFIG_FILES,
        platform,
        wire ? { disableNativeSubagents: true } : runtimeInput.runtimePolicy,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.mapError(
          (cause) => new EffectAcpErrors.AcpSpawnError({ command: resolved.spawn.command, cause }),
        ),
      );
      if (configFiles !== undefined) env.PI_CONFIG_FILES = configFiles;
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(wire
            ? {
                cancelBehavior: "wait-for-prompt" as const,
                ownDetachedProcessGroup: true,
              }
            : {}),
          spawn: {
            ...resolved.spawn,
            ...(wire || options.stopExtension === undefined
              ? {}
              : {
                  args: [
                    ...resolved.spawn.args,
                    "--extension",
                    options.stopExtension.extensionPath,
                  ],
                }),
            extendEnv: false,
            env,
          },
          customModels: readCustomModelEntries(options.settings.customModels).map(
            (entry) => entry.slug,
          ),
          agentMcpServers: (input) =>
            wire
              ? Effect.succeed([])
              : readOmpConfiguredMcpServers(
                  input,
                  runtimeInput.runtimePolicy?.disableNativeSubagents,
                ),
        }),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      if (!wire) return runtime;
      const initialized = yield* runtime.initialize();
      if (initialized.agentInfo?.version !== wire.version) {
        return yield* spawnError("OMP wire: UNVERIFIED_VERSION");
      }
      return { ...runtime, ...guardedRuntime(runtime, wire) };
    });
}

export const makeOhMyPiAdapterV2 = Effect.fn("makeOhMyPiAdapterV2")(function* (
  options: OhMyPiAdapterV2Options,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const runtimeCoordinator = Option.getOrUndefined(
    yield* Effect.serviceOption(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator),
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const platform = options.autoCompactionOff?.platform ?? (yield* HostProcess.Platform);
  const windows = platform === "win32";
  const liveHostEnvironment = options.hostEnvironment ?? options.environment;
  let skillNames: ReadonlySet<string> = new Set();
  const ansiFilters = new Map<string, AnsiFilter>();
  // omp's default agent dir; unwind inherited direnv before reading HOME/PI_CODING_AGENT_DIR.
  const unwoundHostAndInstanceEnv = composeWorkspaceConsumerEnv({
    kind: "provider",
    baseEnv: liveHostEnvironment,
    isWindows: windows,
    delta: {},
    ...(options.instanceEnv === undefined ? {} : { instanceEnv: options.instanceEnv }),
  }).env;
  const fallbackHome = Option.getOrUndefined(
    yield* Effect.serviceOption(HostProcess.HomeDirectory),
  );
  const pinnedProfile = yield* resolveOmpPinnedProfile(unwoundHostAndInstanceEnv, path, {
    platform,
    isWindows: windows,
    fallbackHome,
    fileSystem,
  });
  const governed = liveHostEnvironment.CANICODE_POLICY_PACK !== undefined;
  const managed = governed || liveHostEnvironment.CANICODE_OMP_WIRE_PROFILE !== undefined;
  const uid =
    !managed &&
    platform === "linux" &&
    !options.makeRuntime &&
    options.instanceId === OHMYPI_DEFAULT_INSTANCE_ID
      ? yield* HostProcess.UserId
      : undefined;
  const profile = isolationProfile(options.hostEnvironment, fileSystem, uid, false);
  const scopedProfile = isolationProfile(options.hostEnvironment, fileSystem, uid, true);
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const sessionsDataRoot = managed ? undefined : pinnedProfile.sessionsDataRoot;
  const readChildAgentTranscript =
    path === undefined || sessionsDataRoot === undefined
      ? undefined
      : makeOmpSubagentTranscriptReader({ fileSystem, path, agentDir: sessionsDataRoot });
  const readSessionMetadata =
    path === undefined || sessionsDataRoot === undefined
      ? undefined
      : makeOmpSessionMetadataReader({ fileSystem, path, agentDir: sessionsDataRoot });
  const stopSubagent =
    path === undefined || sessionsDataRoot === undefined || options.stopExtension === undefined
      ? undefined
      : makeOmpSubagentStopper({
          fileSystem,
          path,
          agentDir: sessionsDataRoot,
          stopDir: options.stopExtension.stopDir,
        });
  const startupKey = `ohmypi:${options.instanceId}`;
  const flavor: AcpAdapterV2Flavor = {
    driver: OHMYPI_DRIVER_KIND,
    consumesWorkspaceEnvironment: true,
    capabilities: AcpProviderCapabilitiesV2,
    runtimeHarness: "Oh My Pi",
    mcpOverHttp: true,
    refreshRunMcpOnTurnStart: true,
    customModels: readCustomModelEntries(options.settings.customModels).map((entry) => entry.slug),
    promptFailure: ompPromptFailure,
    instructionSections: {
      interactionMode: options.settings.instructionInteractionMode,
      t3Tools: options.settings.instructionT3Tools,
      runtimeInfo: options.settings.instructionRuntimeInfo,
      pullRequestLinking: options.settings.instructionPullRequestLinking,
    },
    extractElicitationForm: extractOmpAskElicitationForm,
    ...(!managed && {
      clientCapabilitiesMeta: { [OMP_BANKED_RESET]: 1 },
      bankedResetOffer: extractOmpBankedReset,
    }),
    isUserInputTool: isOmpAskToolCall,
    extractProposedPlanMarkdown: extractOmpProposedPlanMarkdown,
    planApprovalElicitation: extractOmpPlanApprovalElicitation,
    interactionModeOptionIds: [OMP_MODE_OPTION_ID],
    reportsPerTurnPromptUsage: true,
    supportsSessionSteering: !managed,
    supportsCompaction: !managed,
    registerExtensions: registerOmpAcpExtensions,
    extractSubagentUpdate: extractOmpSubagentUpdate,
    subagentUpdatesIncludeInput: true,
    subagentsOutlivePrompt: !managed,
    ...(readChildAgentTranscript === undefined ? {} : { readChildAgentTranscript }),
    ...(readSessionMetadata === undefined ? {} : { readSessionMetadata }),
    ...(stopSubagent === undefined ? {} : { stopSubagent }),
    rewriteUserText: (text: string) => Effect.succeed(rewriteOmpSkillMentions(text, skillNames)),
    normalizeSessionUpdate: (notification) => {
      const update = notification.update;
      if (
        (update.sessionUpdate !== "agent_message_chunk" &&
          update.sessionUpdate !== "agent_thought_chunk") ||
        update.content.type !== "text"
      ) {
        return notification;
      }
      const key = `${notification.sessionId}:${update.sessionUpdate}`;
      let filter = ansiFilters.get(key);
      if (filter === undefined) {
        filter = makeAnsiFilter();
        ansiFilters.set(key, filter);
      }
      return {
        ...notification,
        update: {
          ...update,
          content: { ...update.content, text: filter.push(update.content.text) },
        },
      };
    },
    makeRuntime:
      options.makeRuntime ??
      makeOmpRuntime(
        options,
        catalog,
        liveHostEnvironment,
        pinnedProfile,
        path,
        fileSystem,
        platform,
        profile,
        scopedProfile,
        sessions,
      ),
    onAvailableCommandsUpdate: (commands) => {
      const normalized = normalizeAcpRegistryCommands(commands, OMP_SKILL_PREFIXES);
      skillNames = new Set(normalized.skills.map((skill) => skill.name));
      return runtimeCoordinator === undefined
        ? Effect.void
        : runtimeCoordinator.publishAvailableCommands(options.instanceId, normalized);
    },
    ...(runtimeCoordinator === undefined
      ? {}
      : {
          onSessionConfigurationUpdate: (configOptions, modeState, modelState) =>
            runtimeCoordinator.publishLiveConfiguration(
              options.instanceId,
              normalizeAcpRegistryLiveConfiguration(configOptions, modeState, modelState),
            ),
          withRuntimeStartup: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            runtimeCoordinator.withForegroundStartup(startupKey, effect),
        }),
  };
  const makeAdapter = makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor,
    selfInvocation: options.selfInvocation,
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
  });
  const adapter = yield* managed
    ? makeAdapter.pipe(
        Effect.updateService(McpProviderSessions.McpProviderSessions, (sessions) =>
          wireMcpSessions(sessions, governed),
        ),
      )
    : makeAdapter;
  const planAcpTransition = adapter.planSelectionTransition;
  // The wire profile is bound at startup. ACP config writes cannot reauthorize it.
  const planSelectionTransition: typeof planAcpTransition = managed
    ? (input) =>
        input.current.model !== input.target.model ||
        selectedEffort(input.current) !== selectedEffort(input.target)
          ? Effect.succeed({
              type: "reject" as const,
              reason: "Start a new managed OMP session to change the model or thinking level.",
            })
          : planAcpTransition(input)
    : planAcpTransition;
  return Object.assign(adapter, {
    readOnlyProfile: profile,
    scopedProfile,
    planSelectionTransition,
    supportsSubagentStop: stopSubagent !== undefined,
  });
});

export type OhMyPiAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | AcpRegistrySupport.AcpRegistryCatalog
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const createOhMyPiAdapter = Effect.fn("OhMyPiAdapterV2Driver.create")(
  function* (input: ProviderAdapterDriverCreateInput<OhMyPiSettings>) {
    const hostEnvironment = yield* HostProcess.Environment;
    const selfInvocation = yield* resolveSelfInvocation();
    const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const providerHost = yield* ProviderHost.ProviderHost;
    const stopExtension = yield* materializeOmpStopExtension(providerHost.paths.stateDir);
    const autoCompactionOff = input.config.autoCompaction
      ? undefined
      : {
          configPath: yield* materializeOmpAutoCompactionOffConfig(providerHost.paths.stateDir),
          platform: yield* HostProcess.Platform,
        };
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const environment = yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment);
    const instanceEnv = providerInstanceEnvironmentOverrides(
      input.environment,
      environment,
      yield* HostProcess.Platform,
    );
    return yield* makeOhMyPiAdapterV2({
      instanceId: input.instanceId,
      settings: { ...input.config, enabled: input.enabled },
      environment,
      hostEnvironment,
      openWire: providerHost.openAcpWire,
      instanceEnv,
      selfInvocation,
      ...(stopExtension === undefined ? {} : { stopExtension }),
      ...(autoCompactionOff === undefined ? {} : { autoCompactionOff }),
      continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: OHMYPI_DRIVER_KIND,
          threadId,
        }),
    });
  },
  (effect, input) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: OHMYPI_DRIVER_KIND,
            instanceId: input.instanceId,
            detail: "Failed to create Oh My Pi adapter.",
            cause,
          }),
      ),
    ),
);
