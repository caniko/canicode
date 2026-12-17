import {
  MessageId,
  type ModelSelection,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  type TaskFolderError,
  type Project as ProjectRecord,
  type ServerProvider,
  T3_PROJECT_FILE_NAME,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as Paperclip from "../../../orchestration-v2/PaperclipDispatchPolicy.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import { newCommandId, readCaller, resolveProjectId, unavailable } from "../../threadAccess.ts";
import { ProjectToolkit } from "./tools.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") return unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => null));
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if (requested !== null && (yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

/** The composer falls back to the project's t3.json when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(`${workspaceRoot}/${T3_PROJECT_FILE_NAME}`)
    .pipe(Effect.orElseSucceed(() => null));
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parseT3ProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

const launchThread = (requiresAdmission: boolean) =>
  McpToolAccess.startsThreads(
    (input: typeof ProjectToolkit.tools.t3_thread_launch.parametersSchema.Type) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const context = yield* readCaller();
        const { caller } = context;
        const admission = scope.paperclipAdmission;
        if (requiresAdmission && admission?.action !== "start") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Starting a Paperclip thread requires its signed start admission.",
          });
        }
        const admittedSelection = input.modelSelection;
        const driverKind =
          admission === undefined || admittedSelection === undefined
            ? undefined
            : yield* ProviderAdapterRegistry.resolveDriverKind(
                yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2,
                admittedSelection.instanceId,
              );
        if (
          admission !== undefined &&
          (admission.action !== "start" ||
            scope.thread !== undefined ||
            scope.client === undefined ||
            scope.client.linked === true ||
            input.scratch === true ||
            (input.runtimeMode !== undefined && input.runtimeMode !== Paperclip.runtimeMode) ||
            (input.workspaceStrategy !== undefined && input.workspaceStrategy.type !== "root") ||
            !Paperclip.matchesPrimary(admission, admittedSelection, { driverKind }))
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Paperclip requires its admitted primary tuple and pinned project checkout.",
          });
        }
        // A retry with the same key replays the first launch: the ids derive
        // from the caller and the key, and the launch service replays a
        // command it already accepted.
        const commandId =
          admission !== undefined
            ? Paperclip.startAdmissionCommandId(admission.requestId)
            : input.clientRequestId === undefined
              ? yield* newCommandId()
              : Paperclip.launchCommandId(scope.requestNamespace, input.clientRequestId);
        const threadId = ThreadId.make(commandId);
        const messageId = MessageId.make(commandId);
        const attachments = input.attachments ?? [];
        if (admission?.taskSnapshot !== undefined && !input.message?.trim()) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A Paperclip implementation launch requires an initial message.",
          });
        }
        if (
          admission === undefined &&
          input.generateTitle === true &&
          !input.message?.trim() &&
          attachments.length === 0
        )
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Title generation requires a message or attachments. No thread was created.",
          });
        const schemaProblem =
          input.outputSchema === undefined
            ? null
            : outputRequestProblem(input.outputSchema, {
                text: input.message ?? "",
                attachments: input.attachments,
              });
        if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message?.trim()))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
          });
        if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A new thread accepts only pending attachment uploads.",
          });
        if (
          input.scratch === true &&
          (input.projectId !== undefined || input.workspaceStrategy !== undefined)
        )
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
          });
        const projectId =
          input.scratch === true
            ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
                Effect.flatMap((folders) => folders.ensureScratchProject),
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    }),
                ),
              )).projectId
            : yield* resolveProjectId(context, input.projectId);
        // A retry of an accepted launch replays it: it keeps the model it started
        // with and skips the checks only a new launch needs, which the project
        // may no longer pass, such as a base branch deleted since.
        const launched =
          input.clientRequestId === undefined && admission === undefined
            ? null
            : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        const launchedModel =
          launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
        const replaying = launchedModel !== undefined;
        if (launched !== null && replaying && launched.projectId !== projectId)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A launch retry must use the original project.",
          });
        const project =
          admission === undefined &&
          replaying &&
          input.workspaceStrategy?.type !== "existing_worktree"
            ? undefined
            : yield* Project.ProjectService.pipe(
                Effect.flatMap((projects) => projects.getById(projectId)),
                Effect.mapError(unavailable),
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: "The project was not found.",
                        }),
                      ),
                    onSome: Effect.succeed,
                  }),
                ),
              );
        if (admission !== undefined) {
          if (project === undefined || !(yield* Paperclip.matchesCheckout(admission, project))) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The Paperclip project or checkout no longer matches the admission.",
            });
          }
          if (
            launched !== null &&
            (launched.paperclipPolicy === undefined ||
              launched.deletedAt !== null ||
              launched.worktreePath !== null ||
              launched.runtimeMode !== Paperclip.runtimeMode ||
              launched.paperclipPolicy.rootThreadId !== threadId ||
              launched.paperclipPolicy.projectId !== admission.projectId ||
              launched.paperclipPolicy.projectUpdatedAt !== admission.projectUpdatedAt ||
              launched.paperclipPolicy.workspaceRoot !== admission.workspaceRoot ||
              (launched.paperclipPolicy.canDelegate === true) !==
                (admission.canDelegate === true) ||
              launched.paperclipPolicy.taskSnapshot !== admission.taskSnapshot ||
              launched.paperclipPolicy.sandbox?.permissions !== admission.sandbox?.permissions ||
              launched.paperclipPolicy.sandbox?.authId !== admission.sandbox?.authId ||
              !Paperclip.matchesPrimary(admission, launched.paperclipPolicy.primary, {
                driverKind,
              }) ||
              !Paperclip.matchesPrimary(admission, launched.modelSelection, { driverKind }))
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A Paperclip launch retry must match the admitted thread.",
            });
          }
          if (launched !== null) {
            const receipt = yield* context.threads
              .getCommandReceipt(Paperclip.initialMessageCommandId(commandId))
              .pipe(Effect.mapError(unavailable));
            if (Option.isSome(receipt)) {
              if (
                receipt.value.status !== "accepted" ||
                receipt.value.threadId !== threadId ||
                receipt.value.commandType !== "message.dispatch"
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "The original Paperclip launch message was not accepted.",
                });
              }
              const { runs } = yield* context.threads
                .getThreadRecords(threadId, ["runs"])
                .pipe(Effect.mapError(unavailable));
              const run = Paperclip.originalRunForMessage(runs, messageId);
              if (run === undefined) return yield* unavailable();
              if (run.status === "preparing") {
                const launch = yield* ThreadLaunch.ThreadLaunchService;
                yield* launch.prepareRun({ commandId, threadId, runId: run.id });
              }
              return {
                threadId,
                link: McpInvocationContext.threadLinkFor(scope, threadId, launched.title),
                projectId,
                modelSelection: launched.modelSelection,
                runId: run.id,
                status: run.status,
              };
            }
            if (!input.message?.trim() && attachments.length === 0) {
              const creation = yield* context.threads
                .getCommandReceipt(commandId)
                .pipe(Effect.mapError(unavailable));
              if (
                Option.isSome(creation) &&
                creation.value.status === "accepted" &&
                creation.value.threadId === threadId &&
                creation.value.commandType === "thread.create"
              ) {
                return {
                  threadId,
                  link: McpInvocationContext.threadLinkFor(scope, threadId, launched.title),
                  projectId,
                  modelSelection: launched.modelSelection,
                  runId: null,
                  status: null,
                };
              }
            }
          }
        }
        const workspaceStrategy =
          project !== undefined && input.workspaceStrategy?.type === "existing_worktree"
            ? {
                ...input.workspaceStrategy,
                worktreePath: yield* projectWorktreePath(
                  project.workspaceRoot,
                  input.workspaceStrategy.worktreePath,
                ),
              }
            : input.workspaceStrategy;
        const projectSettings =
          replaying || project === undefined
            ? undefined
            : yield* ServerSettings.ServerSettingsService.pipe(
                Effect.flatMap((settings) => settings.getSettings),
                Effect.mapError(unavailable),
                Effect.map(
                  (settings) => resolveProjectSettings(settings, projectId, project).settings,
                ),
              );
        // An outside caller that names no workspace follows the new-threads-in-a-worktree
        // default, as the composer does. Resolve the effective strategy before model validation so
        // implicit worktree launches also preserve machine models alongside parent workspace models.
        const requestedStrategy =
          admission === undefined &&
          workspaceStrategy === undefined &&
          caller === undefined &&
          project !== undefined &&
          projectSettings !== undefined &&
          (projectSettings.defaultThreadEnvMode ??
            (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
            ? yield* defaultWorktreeStrategy(project.workspaceRoot)
            : workspaceStrategy;
        // An omitted startFromOrigin follows the new-worktree setting, as the composer and
        // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
        const strategy =
          projectSettings !== undefined &&
          requestedStrategy?.type === "worktree" &&
          requestedStrategy.startFromOrigin === undefined
            ? {
                ...requestedStrategy,
                startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
              }
            : requestedStrategy;
        // A caller outside a thread has nothing to inherit, so it starts with the
        // project's effective defaults, as the composer does. Its mode stays
        // within the ceiling it was approved with.
        const projectDefaults = caller === undefined ? projectSettings : undefined;
        const candidateModelSelection =
          launchedModel ??
          input.modelSelection ??
          caller?.modelSelection ??
          (projectDefaults
            ? resolveNewThreadModelSelection({
                defaultSelection: projectDefaults.defaultModelSelection,
                fallbackSelection: projectDefaults.fallbackModelSelection,
                providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                  Effect.flatMap((registry) => registry.getProviders),
                ),
                settings: projectDefaults,
                projectId,
                now: DateTime.toEpochMillis(yield* DateTime.now),
              }).selection
            : null) ??
          undefined;
        let validatedModelSelection = candidateModelSelection;
        const isNewWorktree = strategy?.type === "worktree";
        const isExplicitModelSelection = input.modelSelection !== undefined;
        // R48 + R61: Validate explicit model selections AND inherited/project-default selections in
        // existing workspaces against the workspace's fresh model inventory (skipping receipt replay).
        if (
          !replaying &&
          candidateModelSelection !== undefined &&
          (isExplicitModelSelection || !isNewWorktree)
        ) {
          const requestedSelection = candidateModelSelection;
          const { instanceId, model } = requestedSelection;
          const registry = yield* ProviderRegistry.ProviderRegistry;
          // The thread runs in this folder, whose own provider config can add models.
          const cwd =
            strategy?.type === "existing_worktree" ? strategy.worktreePath : project?.workspaceRoot;
          const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
            providers: ReadonlyArray<ServerProvider>,
          ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
            const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd, {
              preserveMachineModels: isNewWorktree,
              failClosedUnverifiedWorkspace: !isNewWorktree,
            }).find((candidate) => candidate.instanceId === instanceId);
            const altWorkspaceModels =
              provider === undefined
                ? undefined
                : OrchestrationMcp.alternateWorkspaceModelsOf(provider);
            if (isExplicitModelSelection) {
              // Checked with the same provider snapshot that validates the options below.
              yield* refuseAgentModePick({
                callerRuntimeMode: context.limits.runtimeMode,
                picked: requestedSelection.options,
                descriptors: [
                  ...providerOptionDescriptors(provider),
                  ...(altWorkspaceModels === undefined
                    ? []
                    : providerOptionDescriptors({ models: altWorkspaceModels })),
                ],
                held:
                  caller?.modelSelection.instanceId === instanceId
                    ? caller.modelSelection.options
                    : undefined,
              });
            }
            if (provider === undefined) return requestedSelection;
            const optionCatalogModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
              provider,
              model,
              requestedSelection.options,
            );
            if (
              optionCatalogModel === undefined &&
              (isExplicitModelSelection ||
                OrchestrationMcp.hasWorkspaceModelInventoryConstraint(provider))
            ) {
              yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
            }
            if (!isExplicitModelSelection) {
              if (!OrchestrationMcp.hasWorkspaceModelInventoryConstraint(provider)) {
                return requestedSelection;
              }
              const filteredOptions = OrchestrationMcp.filterKnownModelOptions(
                provider,
                model,
                requestedSelection.options,
                optionCatalogModel,
              );
              if (
                filteredOptions === undefined ||
                filteredOptions === requestedSelection.options ||
                (requestedSelection.options !== undefined &&
                  filteredOptions.length === requestedSelection.options.length &&
                  filteredOptions.every(
                    (opt, idx) =>
                      opt.id === requestedSelection.options![idx]?.id &&
                      opt.value === requestedSelection.options![idx]?.value,
                  ))
              ) {
                return requestedSelection;
              }
              return { ...requestedSelection, options: filteredOptions };
            }
            const options = yield* OrchestrationMcp.validateModelOptions(
              provider,
              model,
              requestedSelection.options,
              optionCatalogModel,
            );
            return options === undefined || options === requestedSelection.options
              ? requestedSelection
              : { ...requestedSelection, options };
          });
          // R48 + R63: Validate existing workspace rows through the registry's provenance/TTL
          // freshness path before validating model selection, without dispatching discovery if
          // workspace target canonicalization timed out on a stalled mount.
          const providersForValidation =
            cwd === undefined
              ? yield* registry.getProviders
              : yield* Project.ProjectService.pipe(
                  Effect.flatMap((projects) => {
                    const liveScanTarget = Project.getWorkspaceScanTarget(projects);
                    const targetEffect =
                      liveScanTarget !== undefined
                        ? liveScanTarget(cwd)
                        : projects.workspaceScanDirectory(cwd).pipe(
                            Effect.map((scanCwd) => ({
                              scanCwd,
                              physicalScanCwd: undefined,
                              timedOut: false,
                            })),
                          );
                    return targetEffect.pipe(
                      Effect.flatMap((target) =>
                        target.timedOut
                          ? registry.getProviders.pipe(
                              Effect.map((currentProviders) =>
                                currentProviders.map((provider) =>
                                  provider.instanceId !== instanceId
                                    ? provider
                                    : ProviderRegistry.preserveProviderMeta(provider, {
                                        ...provider,
                                        workspaceSnapshots: [
                                          ...(provider.workspaceSnapshots ?? []).filter(
                                            (snapshot) => snapshot.cwd !== cwd,
                                          ),
                                          {
                                            cwd,
                                            checkedAt: provider.checkedAt,
                                            slashCommands: [],
                                            skills: [],
                                            models: [],
                                            modelsPending: true,
                                          },
                                        ],
                                      }),
                                ),
                              ),
                            )
                          : registry.refreshWorkspaceSnapshot({
                              instanceId,
                              cwd,
                              scanCwd: target.scanCwd,
                              resolveScanCwd: () =>
                                liveScanTarget !== undefined
                                  ? liveScanTarget(cwd).pipe(
                                      Effect.map((resolved) =>
                                        resolved.timedOut ? null : resolved.scanCwd,
                                      ),
                                    )
                                  : projects.workspaceScanDirectory(cwd),
                            }),
                      ),
                    );
                  }),
                );
          validatedModelSelection = yield* validateSelection(providersForValidation);
        }
        // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
        if (!replaying && strategy?.type === "worktree")
          yield* ThreadLaunch.ThreadLaunchService.pipe(
            Effect.flatMap((launches) =>
              launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
            ),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
                }),
            ),
          );
        const modelSelection = validatedModelSelection;
        if (modelSelection === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
          });
        if (
          admission !== undefined &&
          !Paperclip.matchesPrimary(admission, modelSelection, { driverKind })
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The resolved primary model does not match the Paperclip admission.",
          });
        }
        let startedRuntimeMode =
          admission !== undefined
            ? yield* resolveRuntimeMode(runtimeMode, Paperclip.runtimeMode)
            : projectDefaults !== undefined && input.runtimeMode === undefined
              ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
                  Effect.orElseSucceed(() => runtimeMode),
                )
              : runtimeMode;
        if (!replaying) {
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          startedRuntimeMode = yield* resolveRuntimeMode(
            startedRuntimeMode,
            admission ? Paperclip.runtimeMode : input.runtimeMode,
            {
              modelSelection,
              supportedRuntimeModes: providers.find(
                (provider) => provider.instanceId === modelSelection.instanceId,
              )?.supportedRuntimeModes,
            },
          );
        }
        const result = yield* ThreadMessageIntake.launchThread({
          commandId,
          threadId,
          projectId,
          title: firstLineTitle(input.title) ?? input.title,
          ...(admission !== undefined
            ? { tags: [...new Set([...(input.tags ?? []), "paperclip"])] }
            : input.tags === undefined
              ? {}
              : { tags: input.tags }),
          ...(admission === undefined && input.generateTitle !== undefined
            ? { generateTitle: input.generateTitle }
            : {}),
          ...(admission === undefined && input.generateTitle === true
            ? {}
            : { titleRenamed: true }),
          ...(admission === undefined
            ? {}
            : {
                paperclipPolicy: {
                  rootThreadId: threadId,
                  projectId,
                  projectUpdatedAt: admission.projectUpdatedAt,
                  workspaceRoot: admission.workspaceRoot,
                  primary: modelSelection,
                  ...(admission.canDelegate === true ? { canDelegate: true } : {}),
                  ...(admission.sandbox === undefined ? {} : { sandbox: admission.sandbox }),
                  ...(admission.taskSnapshot === undefined
                    ? {}
                    : { taskSnapshot: admission.taskSnapshot }),
                },
              }),
          modelSelection,
          runtimeMode: startedRuntimeMode,
          interactionMode,
          // A worker gets its caller's tools as they are now; later changes stay with the caller.
          ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
          workspaceStrategy: strategy ?? { type: "root" },
          // A blank message is no message: clients that fill every optional field send "".
          ...(!input.message?.trim() && attachments.length === 0
            ? {}
            : {
                initialMessage: {
                  messageId,
                  ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                  text: input.message ?? "",
                  attachments,
                  ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
                },
              }),
          createdBy: "agent",
          creationSource: "mcp",
          ...(linkOrigin === undefined ? {} : { linkOrigin }),
          // Kept only alongside linkOrigin: thread.create drops it otherwise.
          ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
          // A link's word for it, like `delegatedFrom`: nothing else may name a run.
          ...(linkOrigin === undefined || input.workflowRun === undefined
            ? {}
            : { workflowRun: input.workflowRun }),
        }).pipe(
          Effect.mapError((error) => {
            if (error._tag === "AttachmentClaimError") {
              return new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.message,
              });
            }
            if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.message,
              });
            }
            // The administrator's ceiling refuses the mode; say so rather than "unavailable".
            if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.cause.message,
              });
            }
            return unavailable();
          }),
        );
        const thread = result.projection.thread;
        const run =
          admission === undefined
            ? result.projection.runs.find((run) => run.userMessageId === messageId)
            : Paperclip.originalRunForMessage(result.projection.runs, messageId);
        return {
          threadId: thread.id,
          link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
          projectId: thread.projectId,
          modelSelection: thread.modelSelection,
          runId: run?.id ?? null,
          status: run?.status ?? null,
        };
      }),
    // The launched thread carries the caller's link, if it has one.
    "stamped",
  );

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_thread_launch: launchThread(false),
  [Paperclip.admittedLaunchTool]: launchThread(true),
  t3_thread_import: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        // The receiving half of a move, which only arrives over a link.
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment moving a thread here can import one.",
          });
        if (input.messages.some((message) => Option.isNone(DateTime.make(message.createdAt))))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Every message needs a createdAt that is a date.",
          });
        const projects = yield* access;
        const project = yield* projects
          .getById(input.projectId)
          .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
        if (project === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        if (input.worktreePath !== undefined && input.bundle !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A bundle lands in a new worktree; omit worktreePath.",
          });
        const worktreePath =
          input.worktreePath === undefined
            ? undefined
            : yield* projectWorktreePath(project.workspaceRoot, input.worktreePath);
        const cwd = worktreePath ?? project.workspaceRoot;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const { instanceId, options } = input.modelSelection;
        let providers = yield* registry.getProviders;
        // R48: Route existing workspace rows through the registry's provenance/TTL freshness check
        // so stale snapshots cannot bypass agent-mode or runtime-mode checks.
        if (runtimeMode !== "full-access" && options?.length) {
          const liveScanTarget = Project.getWorkspaceScanTarget(projects);
          const target =
            liveScanTarget !== undefined
              ? yield* liveScanTarget(cwd)
              : {
                  scanCwd: yield* projects.workspaceScanDirectory(cwd),
                  physicalScanCwd: undefined,
                  timedOut: false,
                };
          if (target.timedOut) {
            // R65: Fail closed when target canonicalization times out for a non-full-access caller
            // passing provider options so neither stale cached descriptors nor missed workspace
            // mode restrictions can bypass agent-mode authorization.
            return yield* new OrchestratorMcpFailure({
              code: "runtime_mode_escalation_denied",
              message:
                "Timed out verifying workspace option descriptors for this directory; cannot authorize provider options for a non-full-access caller.",
            });
          }
          providers = yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd,
            scanCwd: target.scanCwd,
            resolveScanCwd: () =>
              liveScanTarget !== undefined
                ? liveScanTarget(cwd).pipe(
                    Effect.map((resolved) => (resolved.timedOut ? null : resolved.scanCwd)),
                  )
                : projects.workspaceScanDirectory(cwd),
          });
        }
        const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          picked: input.modelSelection.options,
          descriptors: providerOptionDescriptors(provider),
          held: undefined,
        });
        // A mode this provider does not offer steps down, so the thread shows what it runs in.
        const offeredMode = yield* resolveRuntimeMode(runtimeMode, undefined, {
          modelSelection: input.modelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        });
        const imports = yield* ThreadImportService.ThreadImportService;
        const handoffs = yield* HandoffImport.HandoffImport;
        const bundle = input.bundle;
        const workspace =
          bundle === undefined
            ? undefined
            : handoffs.applyBundle({
                repoRoot: project.workspaceRoot,
                handoffId: input.source.handoffId,
                bundle,
                uploadOwner: McpInvocationContext.pendingUploadOwner(scope),
              });
        return yield* imports
          .importThread({
            ...input,
            ...(worktreePath === undefined ? {} : { worktreePath }),
            runtimeMode: offeredMode,
            interactionMode,
            linkOrigin,
            ...(workspace === undefined ? {} : { workspace }),
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure"
                ? error
                : new OrchestratorMcpFailure({
                    code:
                      error._tag === "ThreadImportProjectMismatchError" ||
                      error._tag === "ThreadImportOtherLinkError"
                        ? "invalid_request"
                        : "orchestration_error",
                    message: error.message,
                  }),
            ),
          );
      }),
    // A moved thread carries the link that moved it, like a launch.
    "stamped",
  ),
  t3_project_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      // Identities are resolved: linked environments find this side's project by repository.
      const page = yield* projects
        .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
        .pipe(Effect.mapError(unavailable));
      return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
    }),
  ),
  t3_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(result))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      return (yield* withSavedProjectSettings)(result.value);
    }),
  ),
  t3_project_create: McpToolAccess.writesEnvironment(
    ({ workspaceRoot, ...input }) =>
      Effect.gen(function* () {
        const projects = yield* Project.ProjectService;
        if (workspaceRoot === undefined) {
          // Only updates record model defaults; reject defaults that creation would silently drop.
          if (
            (input.scripts?.length ?? 0) > 0 ||
            (input.trackedFolders?.length ?? 0) > 0 ||
            input.createWorkspaceRootIfMissing !== undefined ||
            (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
            });
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const created = yield* folders
            .createNamedProject({
              name: input.title,
              ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          const project = yield* projects
            .getById(created.projectId)
            .pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
              ),
            );
          return {
            ...(yield* withSavedProjectSettingsAfterCreate)(project),
            ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
          };
        }
        if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update.",
          });
        const commandId = yield* newCommandId();
        const created = yield* projects
          .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
          .pipe(Effect.mapError(projectFailure));
        return (yield* withSavedProjectSettingsAfterCreate)(created);
      }),
    // Linked work may bring the repository it works in; an existing
    // registered workspace is still refused.
    { linkedCallers: "allowed" },
  ),
  t3_project_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const updated = yield* projects
        .update({ ...input, commandId: yield* newCommandId() })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettings)(updated);
    }),
  ),
  t3_project_delete: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      if (yield* folders.isScratchProject(input.projectId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
        });
      const projects = yield* Project.ProjectService;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      return yield* mutateProjectWithClone(projects, clones, {
        ...input,
        type: "project.delete",
        commandId: yield* newCommandId(),
      }).pipe(Effect.mapError(projectFailure));
    }),
  ),
  t3_project_clone: McpToolAccess.writesEnvironment(
    (input) =>
      Effect.gen(function* () {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
        return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.detail,
              }),
          ),
        );
      }),
    // An existing destination is never adopted.
    { linkedCallers: "allowed" },
  ),
});
