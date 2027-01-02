import { digest, isUnrestrictedWriteScope, type Child } from "../orchestration-v2/CoreLedger.ts";
import {
  isolatedDelegationRuntimeMode,
  isolationEfforts,
  type IsolationProfile,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  canixSecretPath,
  canonicalizeCanixVerifyUrl,
  ProviderDriverKind,
  type RunId,
  idleCompactionOf,
  isOperatorRequestDue,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  type ProjectId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  ProviderRequestKind,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  scheduledTaskThreadMode,
  type ServerProvider,
  type ServerProviderModel,
  ThreadId,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  resolveProjectProviderInstanceEnabled,
  SECRET_REQUEST_UNSAVED_NOTE,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@t3tools/shared/model";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { threadPullRequestUpdatedAtMs } from "@t3tools/shared/threadPullRequests";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolvePhysicalDirectoryPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@t3tools/provider-core/server/subagentProjection";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Paperclip from "../orchestration-v2/PaperclipDispatchPolicy.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import { firstLineTitle } from "./firstLineTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import { projectOperatorTurnItemForWire } from "../orchestration-v2/WireProjection.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  clientModeCeiling,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as Metrics from "../observability/Metrics.ts";
import {
  interactionModeRank,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  taskPrompt,
} from "./delegatedTaskModes.ts";
import {
  assertTargetWithinLimits,
  isLiveCallerShell,
  readableDelegatedTaskId,
  threadNotFound,
} from "./threadAccess.ts";
import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";

// Return recoverable handles before common MCP client timeouts expire.
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;
const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const MAX_LISTED_TASKS = 10;
const DEFAULT_THREAD_LIST_LIMIT = 10;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 10;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
const THREAD_READ_TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.";
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_READ_RESULT_MAX_BYTES = 30_000;

const titleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function promptTitle(prompt: string): string {
  const line = prompt.split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() ?? "";
  if (line.length <= 80) return line;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let title = "";
  for (const { segment } of titleGraphemes.segment(line)) {
    if (title.length + segment.length > 80) break;
    title += segment;
  }
  return title;
}

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly driver: ProviderDriverKind;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementRunOutputRejectedError":
      return failure("invalid_request", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

// Without a reason, a Stop reads as the user's (see RUN_STOPPED_BY_USER_REASON).
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scheduledTaskSummary(task: ScheduledTask, mayRun: boolean): OrchestratorMcpScheduledTask {
  return {
    scheduledTaskId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus: task.lastRunStatus,
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

/**
 * Large catalogs (OpenCode and Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);
const LISTED_MODEL_LIMIT = 8;

const OMP_NEON = "antigravity/gemini-4-neon";
const OMP_NEON_ALIAS = /^(?:gemini-)?neon-4$/i;

// Search spellings only. Delegation still requires the advertised slug and wire effort.
function matchesOmpSearchTerm(model: ServerProviderModel, term: string) {
  if (model.slug === OMP_NEON && OMP_NEON_ALIAS.test(term)) return true;
  // OMP slugs put the version before the codename (gemini-4-neon, gpt-6.3-astra).
  const shorthand = /^(?:([a-z][a-z0-9]*)-)?([a-z][a-z0-9]*)-(\d+(?:\.\d+)*)$/.exec(term);
  if (shorthand) {
    const [, family, codename, version] = shorthand;
    const suffix = `-${version}-${codename}`;
    return model.slug.endsWith(family ? `/${family}${suffix}` : suffix);
  }
  const effort = term === "extra" ? "xhigh" : term;
  return model.capabilities?.optionDescriptors?.some(
    (option) =>
      option.id === "thinking" &&
      option.type === "select" &&
      option.options.some((choice) => choice.id === effort),
  );
}

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences:
    | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
    | undefined;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const rank = new Map(input.preferences?.modelOrder?.map((slug, index) => [slug, index]));
  const visible = input.provider.models
    .filter((model) => model.isCustom || !input.preferences?.hiddenModels?.includes(model.slug))
    .toSorted((a, b) => (rank.get(a.slug) ?? rank.size) - (rank.get(b.slug) ?? rank.size));
  const { instanceId, driver, displayName } = input.provider;
  const providerText = `${instanceId} ${driver} ${displayName ?? ""}`.toLowerCase();
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set([
    ...providerText.split(/\s+/),
    ...providerText.split(/[^\p{L}\p{N}]+/u),
  ]);
  const modelText = (model: ServerProviderModel) =>
    `${model.slug} ${model.name} ${model.subProvider ?? ""}`.toLowerCase();
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every(
        (term) => text.includes(term) || (driver === "ohmypi" && matchesOmpSearchTerm(model, term)),
      );
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

/** Option ids and allowed values are all a delegating agent needs; labels are UI copy. */
function capabilityModelOption(descriptor: ProviderOptionDescriptor): OrchestratorMcpModelOption {
  const defaultValue = getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean" ? [false, true] : descriptor.options.map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

/**
 * Marks provider views whose workspace snapshot authoritatively reported an empty model catalog
 * (`models: []`, not pending) so validation rejects explicit models instead of treating `[]` as
 * an unknown/unrestricted catalog.
 */
const authoritativeEmptyWorkspaceModels = new WeakSet<ServerProvider>();

/**
 * Marks provider views whose existing-workspace model inventory was resolved (or failed closed),
 * so inherited and default selections are also checked against the workspace's advertised models.
 */
const workspaceModelConstraintProviders = new WeakSet<ServerProvider>();

export const hasWorkspaceModelInventoryConstraint = (provider: ServerProvider): boolean =>
  authoritativeEmptyWorkspaceModels.has(provider) ||
  workspaceModelConstraintProviders.has(provider);

/**
 * Stores the parent workspace's model catalog alongside a merged new-worktree provider view so
 * option validation can accept a complete requested option set valid on EITHER the machine catalog
 * OR the workspace catalog without discarding shared-slug workspace descriptors or mixing options
 * across incompatible backends.
 */
const alternateNewWorktreeWorkspaceModels = new WeakMap<
  ServerProvider,
  ReadonlyArray<ServerProviderModel>
>();

export const alternateWorkspaceModelsOf = (
  provider: ServerProvider,
): ReadonlyArray<ServerProviderModel> | undefined =>
  alternateNewWorktreeWorkspaceModels.get(provider);

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
  options?: {
    readonly preserveMachineModels?: boolean;
    readonly failClosedUnverifiedWorkspace?: boolean;
  },
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const workspaceSnapshot = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        );
        // R60: When validating an existing workspace (not a brand-new worktree or UI browse),
        // fail closed on pending or missing Claude workspace model inventories instead of silently
        // falling back to the machine catalog.
        if (
          options?.failClosedUnverifiedWorkspace === true &&
          options?.preserveMachineModels !== true
        ) {
          const pendingWorkspaceModels = workspaceSnapshot?.modelsPending === true;
          const missingClaudeWorkspaceRow =
            workspaceSnapshot === undefined &&
            provider.driver === "claudeAgent" &&
            provider.workspaceBasisRevision !== undefined;
          if (pendingWorkspaceModels || missingClaudeWorkspaceRow) {
            const unverified = { ...provider, models: [] as ReadonlyArray<ServerProviderModel> };
            authoritativeEmptyWorkspaceModels.add(unverified);
            workspaceModelConstraintProviders.add(unverified);
            return unverified;
          }
        }
        const workspaceModels = workspaceSnapshot?.models;
        if (workspaceModels === undefined) {
          // R63: Only treat a compacted `models: undefined` workspace row as an authoritative
          // model inventory constraint for drivers that actually scan workspace models (Claude),
          // never for command-only workspace rows (such as Pi, whose live adapter discovers
          // workspace-extension models at turn time).
          if (
            options?.failClosedUnverifiedWorkspace === true &&
            options?.preserveMachineModels !== true &&
            workspaceSnapshot !== undefined &&
            provider.driver === "claudeAgent"
          ) {
            const constrained = { ...provider };
            workspaceModelConstraintProviders.add(constrained);
            return constrained;
          }
          return provider;
        }
        if (options?.preserveMachineModels !== true) {
          const replaced = { ...provider, models: workspaceModels };
          workspaceModelConstraintProviders.add(replaced);
          if (workspaceModels.length === 0 && workspaceSnapshot?.modelsPending !== true) {
            authoritativeEmptyWorkspaceModels.add(replaced);
          }
          return replaced;
        }
        const seen = new Set(provider.models.map((model) => model.slug));
        const extraWorkspaceModels = workspaceModels.filter((model) => !seen.has(model.slug));
        const merged =
          extraWorkspaceModels.length === 0
            ? { ...provider }
            : { ...provider, models: [...provider.models, ...extraWorkspaceModels] };
        alternateNewWorktreeWorkspaceModels.set(merged, workspaceModels);
        return merged;
      });

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/**
 * On the generic ACP driver an unlisted model can belong to the catalog another picked option
 * switches to (an agent's provider choice). Returns the listed model whose descriptors offer that
 * switch; the ACP session checks the model against the catalog the agent advertises after applying
 * it. Other drivers hand an unknown slug straight to their CLI, so they keep the up-front refusal.
 */
export const modelCatalogSwitchedByOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) => {
  if (
    provider.driver !== ACP_DRIVER_KIND ||
    options === undefined ||
    advertisedModel(provider, model) !== undefined
  ) {
    return undefined;
  }
  return provider.models.find((candidate) =>
    options.some((selection) => {
      const descriptor = candidate.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === selection.id,
      );
      return (
        descriptor?.type === "select" &&
        descriptor.role === undefined &&
        descriptor.currentValue !== selection.value &&
        descriptor.options.some((choice) => choice.id === selection.value)
      );
    }),
  );
};

/** A provider that lists no models accepts any slug, unless its workspace explicitly reported an empty inventory. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (
    (provider.models.length === 0 && !authoritativeEmptyWorkspaceModels.has(provider)) ||
    advertisedModel(provider, model) !== undefined
  ) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? provider.models.length === 0
          ? `Model ${model} is not advertised by provider ${provider.instanceId}. No models are available for this workspace.`
          : `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/** Older persisted selections or providers without descriptors can still hold options or values a model does not declare. */
function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => {
    const descriptor = descriptors.find((candidate) => candidate.id === option.id);
    if (descriptor === undefined) return false;
    if (descriptor.type === "boolean") return typeof option.value === "boolean";
    if (descriptor.type === "select") {
      return descriptor.options.some((choice) => choice.id === option.value);
    }
    return true;
  });
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

const validateModelOptionsWithDescriptors = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<
  {
    readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
    readonly descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined;
  },
  OrchestratorMcpFailure
> => {
  const validateAgainst = (candidateModel: ServerProviderModel | undefined) => {
    const descriptors = candidateModel?.capabilities?.optionDescriptors;
    const normalized = withLegacyUltracodeEffort(descriptors, options);
    if (normalized === undefined) {
      return { ok: true as const, normalized: undefined, descriptors };
    }
    const invalid = invalidOptionSelections(normalized, descriptors);
    return invalid.length === 0
      ? { ok: true as const, normalized, descriptors }
      : { ok: false as const, invalid, descriptors };
  };
  const primary = validateAgainst(descriptorModel);
  if (primary.ok) {
    return Effect.succeed({ options: primary.normalized, descriptors: primary.descriptors });
  }
  // R59 + R60: On new-worktree launches, validate the complete requested option set against the
  // parent workspace model copy too (never mixing descriptors across incompatible backends) and
  // return the matched candidate's descriptors so inherited options cannot mix across catalogs.
  const altModels = alternateNewWorktreeWorkspaceModels.get(provider);
  if (altModels !== undefined) {
    const altProvider = { ...provider, models: altModels };
    const altModel =
      advertisedModel(altProvider, model) ??
      modelCatalogSwitchedByOptions(altProvider, model, options);
    if (altModel !== undefined) {
      const alternate = validateAgainst(altModel);
      if (alternate.ok) {
        return Effect.succeed({
          options: alternate.normalized,
          descriptors: alternate.descriptors,
        });
      }
    }
  }
  return Effect.fail(
    failure(
      "invalid_request",
      `Model ${model} on provider ${provider.instanceId} rejected options: ${primary.invalid.join(" ")}`,
    ),
  );
};

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> =>
  validateModelOptionsWithDescriptors(provider, model, options, descriptorModel).pipe(
    Effect.map((validated) => validated.options),
  );

/**
 * Normalize and prune inherited/default options against the destination model's advertised
 * option descriptors so workspace-unsupported options (e.g. `1m` on a `200k`-only workspace)
 * are never forwarded into a launch that would reject them at turn start (R62).
 */
export const filterKnownModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): ReadonlyArray<ProviderOptionSelection> | undefined => {
  if (options === undefined) return undefined;
  const descriptors = descriptorModel?.capabilities?.optionDescriptors;
  if (descriptors === undefined) return options;
  return knownOptions(withLegacyUltracodeEffort(descriptors, options), descriptors);
};

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (
    target.thread.lineage.parentThreadId !== parent.thread.id ||
    target.thread.lineage.relationshipToParent !== "subagent"
  ) {
    return [];
  }
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

function pageIncludesTerminalTaskResult(input: {
  readonly parentThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const transfer = taskResultTransfer(input.parentThreadId, input.target, input.task);
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = subagentResultForRun(input.target, run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = monitorUpdateRunIds(projection.messages, projection.runs);
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail =
    firstLineTitle(input.title) ||
    input.prompt
      ?.trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim();
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  if (detail.length <= 80) return detail;
  let end = 77;
  const previous = detail.charCodeAt(end - 1);
  const next = detail.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${detail.slice(0, end)}...`;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil"> {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

// Provider-internal links (parentTaskId, providerInstanceId) stay out of agent results.
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
): Required<Pick<OrchestratorMcpThreadListItem, "blockedOnThreadWait" | "pendingBackgroundTasks">> {
  return {
    blockedOnThreadWait: thread.blockedOnThreadWait === true,
    pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).map((task) => ({
      taskId: task.taskId,
      kind: task.kind,
      ...(task.description === undefined ? {} : { description: task.description }),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: normalizeThreadPullRequestKey(link).host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(shell: OrchestrationV2ThreadShell): OrchestratorMcpThreadListItem["status"] {
  if (shell.activityRunStatus != null) return shell.activityRunStatus;
  if (shell.status === "failed") return shell.status;
  return backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    ? "waiting"
    : shell.status;
}

const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: threadLinkFor(scope, shell.id, shell.title),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

function detailActiveRunId(
  shell: OrchestrationV2ThreadShell,
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): RunId | null {
  if (shell.activeRunId !== null) return shell.activeRunId;
  if (shell.activityRunStatus !== "waiting") return null;
  if (shell.status === "waiting") return shell.latestRunId;
  return (
    projection.runs
      .filter((run) => run.status === "waiting")
      .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.id ?? null
  );
}

function isBlockingOperatorCard(item: OrchestrationV2TurnItem, nowMs: number): boolean {
  return (
    item.type === "operator_request" &&
    item.status === "waiting" &&
    item.request.waitPolicy.mode === "sync" &&
    !item.request.demotedToAsync &&
    !isOperatorRequestDue(item.request, nowMs)
  );
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "turnItems"
  >,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  let pendingRequestCount = 0;
  for (const request of projection.runtimeRequests) {
    if (request.status === "pending") pendingRequestCount++;
  }
  for (const item of projection.turnItems) {
    if (isBlockingOperatorCard(item, nowMs)) pendingRequestCount++;
  }
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(shell),
    latestRunId: shell.latestRunId,
    activeRunId: detailActiveRunId(shell, projection),
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    lastTitleRegeneration:
      projection.thread.lastTitleRegeneration == null
        ? null
        : {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    runCount,
    itemCount,
    pendingRequestCount,
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...threadBackgroundWork(shell),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
): OrchestratorMcpThreadRun {
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    executedModel: runExecutedModel(projection, run),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

// Thread reads show a webhook's signing secret as withheld.

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : null;

function withoutWebhookSigningSecret(toolInput: unknown): unknown {
  const input = asRecord(toolInput);
  const schedule = asRecord(input?.schedule);
  const signature = asRecord(schedule?.signature);
  if (typeof signature?.secret !== "string") return toolInput;
  return { ...input, schedule: { ...schedule, signature: { ...signature, secret: WITHHELD } } };
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request": {
      if (item.questionAnswer === undefined) return jsonText(item.questions);
      const attachmentsByQuestionId = Object.fromEntries(
        Object.entries(item.questionAnswer.attachmentsByQuestionId).flatMap(
          ([questionId, attachments]) =>
            attachments === undefined || attachments.length === 0
              ? []
              : [
                  [
                    questionId,
                    attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({
                      type,
                      id,
                      name,
                      mimeType,
                      sizeBytes,
                    })),
                  ],
                ],
        ),
      );
      return jsonText({
        answers: item.questionAnswer.answers,
        ...(Object.keys(attachmentsByQuestionId).length === 0 ? {} : { attachmentsByQuestionId }),
        questions: item.questions,
      });
    }
    case "operator_request":
      return (
        [item.request.reason, item.request.receipt?.summary].filter(Boolean).join("\n") || null
      );
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "canix_secret_request":
      return `Asked the user to register ${item.label} in Canix (${canixSecretPath(item.canix)}): ${item.canixStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the T3 team: ${item.feedbackStatus}.`;
    case "handoff_request":
      return `Asked the user to move this thread${item.label === undefined ? "" : ` to ${item.label}`}: ${item.handoffStatus}.`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output: item.output,
      });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function textPageStart(text: string | null, offset: number): number {
  if (text === null || offset <= 0 || offset >= text.length) return offset;
  const code = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset - 1 : offset;
}

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): OrchestratorMcpThreadTimelineItem {
  const itemText = turnItemText(input.row.item);
  const text = itemText === null ? null : withoutWebhookUrlToken(itemText);
  const offset = textPageStart(text, input.textOffset ?? 0);
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    type: input.row.item.type,
    status: input.row.item.status,
    title: input.row.item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    nextTextOffset: textTruncated ? end : null,
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  input: Parameters<typeof timelineItem>[0],
  maxBytes: number,
): OrchestratorMcpThreadTimelineItem {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => jsonBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || jsonBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => jsonBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_READ_RESULT_MAX_BYTES; `start` is the first kept index. Never empty for a non-empty page.
 */
function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof timelineItem>[0]>,
  newestFirst: boolean,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const budget = Math.max(
    THREAD_READ_RESULT_MAX_BYTES - jsonBytes({ ...envelope, items: [] }),
    THREAD_READ_RESULT_MAX_BYTES / 2,
  );
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(input);
    bytes += jsonBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(input, budget));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const platformOption = yield* Effect.serviceOption(HostProcess.Platform);
  const isWindows = Option.getOrElse(platformOption, () => "linux") === "win32";
  // R62: Use single-pass deadline-bounded `workspaceScanTarget` when available so
  // canonicalization runs once under one 1 s budget instead of two passes.
  const liveScanTarget = ProjectService.getWorkspaceScanTarget(projects);
  const resolveScanTarget = (targetCwd: string) =>
    liveScanTarget !== undefined
      ? liveScanTarget(targetCwd)
      : projects.workspaceScanDirectory(targetCwd).pipe(
          Effect.flatMap((scanCwd) =>
            Option.isSome(fileSystemOption) && Option.isSome(pathOption)
              ? resolvePhysicalDirectoryPath(scanCwd, isWindows).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystemOption.value),
                  Effect.provideService(Path.Path, pathOption.value),
                  Effect.map((physicalScanCwd) => ({
                    scanCwd,
                    physicalScanCwd,
                    timedOut: false,
                  })),
                )
              : Effect.succeed({ scanCwd, physicalScanCwd: undefined, timedOut: false }),
          ),
          Effect.timeoutOption("1000 millis"),
          Effect.map((maybe) =>
            Option.isSome(maybe)
              ? maybe.value
              : { scanCwd: targetCwd, physicalScanCwd: undefined, timedOut: true },
          ),
        );

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const selection = resolveProjectSettings(settings, project.id, project).settings
      .defaultModelSelection;
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const secretRequests = yield* SecretRequests.SecretRequests;

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    });

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missingMessage = "Pass projectId: this MCP client is not running inside a T3 thread.",
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(failure("target_required", missingMessage));

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    // Keeps legacy import and project validation; callers read only the thread row.
    return yield* threadManagement
      .getProjectThreadRecords({ projectId: shell.projectId, threadId }, [])
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadManagementFailure),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, scope.thread?.providerInstanceId)
            ? Effect.void
            : Effect.fail(notActive),
        ),
      );
    }
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(notActive)
      : Effect.void;
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const runWaitNeedsInput = Effect.fn("OrchestratorMcpService.runWaitNeedsInput")(function* (
    projectId: ProjectId,
    waitedRun: OrchestrationV2Run,
    followWakes: boolean,
  ) {
    const { threadId } = waitedRun;
    const { runs, turnItems, runtimeRequests } = yield* threadManagement
      .getProjectThreadRecords({ projectId, threadId }, ["runs", "turnItems", "runtimeRequests"], {
        runStatuses: ["queued", ...ThreadManagementService.ACTIVE_RUN_STATUSES],
        turnItemTypes: ["operator_request"],
        turnItemStatuses: ["waiting"],
        runtimeRequestStatuses: ["pending"],
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const current = runs.find((run) => run.id === waitedRun.id);
    const following =
      followWakes &&
      current === undefined &&
      ThreadManagementService.isTerminalRunStatus(waitedRun.status);
    const blockingRuns = new Set<RunId>();
    // Queued runs cannot own live requests; the active run blocks them regardless of creation order.
    for (const run of runs) {
      if (
        ThreadManagementService.isActiveRun(run) &&
        (run.id === current?.id ||
          current?.status === "queued" ||
          (following && run.ordinal > waitedRun.ordinal))
      ) {
        blockingRuns.add(run.id);
      }
    }
    if (blockingRuns.size === 0) return false;
    const nowMs = yield* Clock.currentTimeMillis;
    if (
      turnItems.some(
        (item) =>
          item.runId !== null &&
          blockingRuns.has(item.runId) &&
          isBlockingOperatorCard(item, nowMs),
      )
    ) {
      return true;
    }
    const nodeIds = runtimeRequests
      .filter(
        (request) => request.status === "pending" && request.responseCapability.type === "live",
      )
      .map((request) => request.nodeId);
    if (nodeIds.length === 0) return false;
    const { nodes } = yield* threadManagement
      .getThreadRecords(threadId, ["nodes"], { nodeIds })
      .pipe(Effect.mapError(threadManagementFailure));
    return nodes.some((node) => node.runId !== null && blockingRuns.has(node.runId));
  });

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    const exactShell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    const candidate = exactShell === null ? readableDelegatedTaskId(threadId) : null;
    const shell =
      candidate === null
        ? exactShell
        : yield* threadManagement
            .getThreadShell(candidate)
            .pipe(Effect.mapError(threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} is no longer available.`,
      );
    }
    const input = { projectId: shell.projectId, threadId: shell.id };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(
          input,
          ["runs", "providerTurns", "runtimeRequests", "turnItems", "contextTransfers"],
          {
            turnItemTypes: ["operator_request"],
            turnItemStatuses: ["waiting"],
          },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent, target, shell, runCount: target.runs.length } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests", "turnItems"], {
        latestRunLimit: runLimit,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["operator_request"],
        turnItemStatuses: ["waiting"],
      }),
      threadManagement.getRunCount(shell.id),
    ]).pipe(Effect.mapError(threadManagementFailure));
    const { providerTurns } = yield* threadManagement
      .getProjectThreadRecords(input, ["providerTurns"], {
        providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, runCount } as const;
  });

  const loadProviders = providerRegistry.getProviders;
  const isolationProfile = Effect.fnUntraced(function* (
    instanceId: ModelSelection["instanceId"],
    kind: "readOnlyProfile" | "scopedProfile",
  ) {
    if (instanceId !== "ohmypi") return;
    const adapter = yield* providerAdapters.get(instanceId).pipe(Effect.option);
    if (Option.isNone(adapter) || adapter.value.driver !== "ohmypi") return;
    const profile = adapter.value[kind];
    if (profile) return yield* profile;
  });

  /** The folder the composer's model picker scans for this thread. */
  const parentWorkspaceCwd = (parent: Pick<OrchestrationV2ThreadProjection, "thread">) =>
    parent.thread.worktreePath
      ? Effect.succeed(parent.thread.worktreePath)
      : projects.getById(parent.thread.projectId).pipe(
          Effect.map((project) =>
            Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
          ),
          Effect.orElseSucceed(() => undefined),
        );

  const scanWorkspace = (
    instanceId: ServerProvider["instanceId"],
    cwd: string,
    pinnedScanCwd?: string,
    options?: { readonly failClosedOnUnverified?: boolean },
  ) =>
    (pinnedScanCwd === undefined
      ? resolveScanTarget(cwd)
      : Effect.succeed({
          scanCwd: pinnedScanCwd,
          physicalScanCwd: pinnedScanCwd,
          timedOut: false,
        })
    ).pipe(
      Effect.flatMap((target) =>
        target.timedOut
          ? // R65: Never return a cached workspace row on target canonicalization timeout; strip
            // `cwd` (or insert a fail-closed pending empty row when validating existing workspaces).
            loadProviders.pipe(
              Effect.map((currentProviders) =>
                currentProviders.map((provider) => {
                  if (provider.instanceId !== instanceId) return provider;
                  const withoutCwd = (provider.workspaceSnapshots ?? []).filter(
                    (snapshot) => snapshot.cwd !== cwd,
                  );
                  return options?.failClosedOnUnverified === true
                    ? ProviderRegistry.preserveProviderMeta(provider, {
                        ...provider,
                        workspaceSnapshots: [
                          ...withoutCwd,
                          {
                            cwd,
                            checkedAt: provider.checkedAt,
                            slashCommands: [],
                            skills: [],
                            models: [],
                            modelsPending: true,
                          },
                        ],
                      })
                    : ProviderRegistry.preserveProviderMeta(provider, {
                        ...provider,
                        workspaceSnapshots: withoutCwd,
                      });
                }),
              ),
            )
          : providerRegistry.refreshWorkspaceSnapshot({
              instanceId,
              cwd,
              scanCwd: target.physicalScanCwd ?? target.scanCwd,
              // R54 + R65: Re-resolve the physical target at commit time (returning `null` on timeout).
              resolveScanCwd: () =>
                resolveScanTarget(cwd).pipe(
                  Effect.map((resolved) =>
                    resolved.timedOut ? null : (resolved.physicalScanCwd ?? resolved.scanCwd),
                  ),
                ),
            }),
      ),
    );

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  /** Background agents miss foreground-only health probes; re-probe once before refusing. */
  const assertTargetEnabledForProject = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    commandId: CommandId,
    target: Pick<ResolvedTarget, "modelSelection">,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId: parent.thread.projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const scanWorkspaces = Effect.fnUntraced(function* (
    baseProviders: ReadonlyArray<ServerProvider>,
    instanceIds: ReadonlyArray<ServerProvider["instanceId"]>,
    cwd: string,
    options?: {
      readonly failClosedOnUnverified?: boolean;
      readonly matchProvider?: (provider: ServerProvider) => boolean;
    },
  ) {
    if (instanceIds.length === 0 && options?.matchProvider === undefined) return baseProviders;
    // R49 + R50 + R59: Consume each scan's ownership-filtered row instead of discarding scan
    // results and reloading raw `getProviders`, preserve current provider membership (including
    // providers added/enabled mid-scan), and distinguish unverified workspace inventories from
    // machine fallbacks when validating existing workspaces.
    const scannedByInstance = new Map<ServerProvider["instanceId"], ServerProvider | undefined>();
    const isScannedStaleAgainstLatest = (
      latest: ServerProvider,
      scanned: ServerProvider | undefined,
    ): boolean => {
      if (scanned === undefined) return true;
      if (
        latest.workspaceBasisEpoch !== undefined &&
        latest.workspaceBasisEpoch !== scanned.workspaceBasisEpoch
      ) {
        return true;
      }
      if (latest.workspaceBasisRevision !== undefined) {
        return (
          scanned.workspaceBasisRevision === undefined ||
          latest.workspaceBasisRevision > scanned.workspaceBasisRevision
        );
      }
      return (
        latest.workspaceRescannedAt !== scanned.workspaceRescannedAt ||
        latest.enabled !== scanned.enabled ||
        JSON.stringify(latest.auth) !== JSON.stringify(scanned.auth)
      );
    };
    const runBatch = (targets: ReadonlyArray<ServerProvider["instanceId"]>, scanCwd: string) =>
      Effect.forEach(
        targets,
        (targetInstanceId) =>
          scanWorkspace(targetInstanceId, cwd, scanCwd).pipe(
            Effect.tap((providers) =>
              Effect.sync(() => {
                scannedByInstance.set(
                  targetInstanceId,
                  providers.find((candidate) => candidate.instanceId === targetInstanceId),
                );
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
    let activeScanTarget = yield* resolveScanTarget(cwd);
    const allTargetIds = [...instanceIds];
    if (options?.matchProvider !== undefined) {
      const freshBeforeScan = yield* loadProviders;
      for (const provider of freshBeforeScan) {
        if (
          provider.enabled &&
          options.matchProvider(provider) &&
          !allTargetIds.includes(provider.instanceId)
        ) {
          allTargetIds.push(provider.instanceId);
        }
      }
    }
    if (allTargetIds.length === 0) return yield* loadProviders;
    // R63: If target canonicalization timed out on a stalled mount, do not dispatch provider
    // discovery; fail closed with pending/unverified workspace rows when required.
    if (activeScanTarget.timedOut) {
      const currentProviders = yield* loadProviders;
      const targetSet = new Set(allTargetIds);
      return currentProviders.map((provider) => {
        if (!targetSet.has(provider.instanceId)) return provider;
        const withoutCwd = (provider.workspaceSnapshots ?? []).filter(
          (snapshot) => snapshot.cwd !== cwd,
        );
        return options?.failClosedOnUnverified === true
          ? ProviderRegistry.preserveProviderMeta(provider, {
              ...provider,
              workspaceSnapshots: [
                ...withoutCwd,
                {
                  cwd,
                  checkedAt: provider.checkedAt,
                  slashCommands: [],
                  skills: [],
                  models: [],
                  modelsPending: true,
                },
              ],
            })
          : ProviderRegistry.preserveProviderMeta(provider, {
              ...provider,
              workspaceSnapshots: withoutCwd,
            });
      });
    }
    yield* runBatch(allTargetIds, activeScanTarget.physicalScanCwd ?? activeScanTarget.scanCwd);
    // R58: Read live provider revisions AFTER the awaited cwd lookup so a publication during cwd
    // resolution cannot slip past the freshness comparison.
    const latestScanTarget = yield* resolveScanTarget(cwd);
    let finalProviders = yield* loadProviders;
    const scanCwdChanged =
      !latestScanTarget.timedOut &&
      (latestScanTarget.scanCwd !== activeScanTarget.scanCwd ||
        latestScanTarget.physicalScanCwd !== activeScanTarget.physicalScanCwd);
    if (scanCwdChanged) {
      activeScanTarget = latestScanTarget;
    }
    const latestByInstance = new Map(
      finalProviders.map((provider) => [provider.instanceId, provider] as const),
    );
    const markTargetUnverified = (
      targetInstanceId: ServerProvider["instanceId"],
      latest: ServerProvider,
    ) => {
      if (options?.failClosedOnUnverified === true) {
        const unverifiedEmptyRow = {
          cwd,
          checkedAt: latest.checkedAt,
          models: [] as ReadonlyArray<ServerProviderModel>,
          slashCommands: [],
          skills: [],
        };
        scannedByInstance.set(
          targetInstanceId,
          ProviderRegistry.preserveProviderMeta(latest, {
            ...latest,
            workspaceSnapshots: [
              ...(latest.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
              unverifiedEmptyRow,
            ],
          }),
        );
      } else {
        const { workspaceSnapshots: _workspaceSnapshots, ...machineOnly } = latest;
        scannedByInstance.set(
          targetInstanceId,
          ProviderRegistry.preserveProviderMeta(latest, machineOnly),
        );
      }
    };
    const staleTargets: Array<ServerProvider["instanceId"]> = [];
    if (latestScanTarget.timedOut) {
      // R64: A timeout during post-scan validation leaves the workspace unverified; never return
      // the earlier scanned provider row when revision/account/cwd could have shifted.
      for (const targetInstanceId of allTargetIds) {
        const latest = latestByInstance.get(targetInstanceId);
        if (latest === undefined) {
          scannedByInstance.set(targetInstanceId, undefined);
        } else {
          markTargetUnverified(targetInstanceId, latest);
        }
      }
    } else {
      for (const targetInstanceId of allTargetIds) {
        const latest = latestByInstance.get(targetInstanceId);
        const scanned = scannedByInstance.get(targetInstanceId);
        if (latest === undefined) {
          scannedByInstance.set(targetInstanceId, undefined);
        } else if (scanCwdChanged || isScannedStaleAgainstLatest(latest, scanned)) {
          staleTargets.push(targetInstanceId);
        }
      }
      if (options?.matchProvider !== undefined) {
        for (const latest of finalProviders) {
          if (
            latest.enabled &&
            options.matchProvider(latest) &&
            !allTargetIds.includes(latest.instanceId)
          ) {
            allTargetIds.push(latest.instanceId);
            staleTargets.push(latest.instanceId);
          }
        }
      }
    }
    if (staleTargets.length > 0) {
      yield* runBatch(staleTargets, activeScanTarget.physicalScanCwd ?? activeScanTarget.scanCwd);
      const finalScanTarget = yield* resolveScanTarget(cwd);
      finalProviders = yield* loadProviders;
      const scanCwdShiftedAgain =
        finalScanTarget.timedOut ||
        finalScanTarget.scanCwd !== activeScanTarget.scanCwd ||
        finalScanTarget.physicalScanCwd !== activeScanTarget.physicalScanCwd;
      const finalByInstance = new Map(
        finalProviders.map((provider) => [provider.instanceId, provider] as const),
      );
      // R51 + R52 + R53 + R59 + R60 + R64: Validate EVERY target against the final publication AND
      // final scanCwd + physical directory (including timeout) without trusting unfiltered raw
      // `latest.workspaceSnapshots` rows from `loadProviders`.
      for (const targetInstanceId of allTargetIds) {
        const latest = finalByInstance.get(targetInstanceId);
        const scanned = scannedByInstance.get(targetInstanceId);
        if (latest === undefined) {
          scannedByInstance.set(targetInstanceId, undefined);
        } else if (scanCwdShiftedAgain || isScannedStaleAgainstLatest(latest, scanned)) {
          markTargetUnverified(targetInstanceId, latest);
        }
      }
    }
    return finalProviders.flatMap((provider) => {
      if (!scannedByInstance.has(provider.instanceId)) {
        // R61: Providers first observed after the final retry were never verified against `cwd`;
        // fail closed for matching targets under existing-workspace validation or strip raw rows.
        const isMatchingEnabled =
          provider.enabled &&
          (options?.matchProvider === undefined ? false : options.matchProvider(provider));
        if (isMatchingEnabled && options?.failClosedOnUnverified === true) {
          const unverifiedEmptyRow = {
            cwd,
            checkedAt: provider.checkedAt,
            models: [] as ReadonlyArray<ServerProviderModel>,
            slashCommands: [],
            skills: [],
          };
          return [
            ProviderRegistry.preserveProviderMeta(provider, {
              ...provider,
              workspaceSnapshots: [
                ...(provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd !== cwd),
                unverifiedEmptyRow,
              ],
            }),
          ];
        }
        if (provider.workspaceSnapshots !== undefined) {
          const { workspaceSnapshots: _workspaceSnapshots, ...machineOnly } = provider;
          return [ProviderRegistry.preserveProviderMeta(provider, machineOnly)];
        }
        return [provider];
      }
      const scanned = scannedByInstance.get(provider.instanceId);
      return scanned === undefined ? [] : [scanned];
    });
  });

  const resolveTargetRechecking = Effect.fn("OrchestratorMcpService.resolveTargetRechecking")(
    function* (
      input: Parameters<typeof resolveTarget>[0] & {
        readonly cwd: string | undefined;
        readonly preserveMachineModels?: boolean;
      },
    ) {
      const instanceId =
        input.target?.providerInstanceId ??
        (input.target?.driverKind === undefined
          ? input.parent.thread.modelSelection.instanceId
          : undefined);
      let providers = input.providers;
      const failClosedOnUnverified = input.preserveMachineModels !== true;
      // R48 + R51 + R59 + R60: Validate existing workspace rows through the registry's
      // provenance/TTL freshness path AND final-publication basis check before target selection so
      // models removed by settings, direnv, failed probes, or concurrent replacement cannot pass.
      // Receipt replays (`skipProjectEnablementFilter`) start no new work and skip live rescans.
      if (input.cwd !== undefined && input.skipProjectEnablementFilter !== true) {
        if (instanceId !== undefined) {
          providers = yield* scanWorkspaces(providers, [instanceId], input.cwd, {
            failClosedOnUnverified,
          });
        } else if (input.target?.driverKind !== undefined) {
          const requestedDriverKind = input.target.driverKind;
          const matchingEnabled = providers.filter(
            (provider) => provider.enabled && provider.driver === requestedDriverKind,
          );
          providers = yield* scanWorkspaces(
            providers,
            matchingEnabled.map((provider) => provider.instanceId),
            input.cwd,
            {
              failClosedOnUnverified,
              matchProvider: (provider) => provider.driver === requestedDriverKind,
            },
          );
        }
      }
      const workspaceModelOptions = {
        ...(input.preserveMachineModels === true ? { preserveMachineModels: true } : {}),
        ...(failClosedOnUnverified ? { failClosedUnverifiedWorkspace: true } : {}),
      };
      const resolved = resolveTarget({
        ...input,
        providers: withWorkspaceModels(providers, input.cwd, workspaceModelOptions),
      });
      if (instanceId === undefined) return yield* resolved;
      return yield* resolved.pipe(
        Effect.catchIf(
          (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
          () =>
            (input.cwd === undefined
              ? providerRegistry.refreshInstance(instanceId)
              : providerRegistry
                  .refreshInstance(instanceId)
                  .pipe(
                    Effect.andThen(
                      scanWorkspace(instanceId, input.cwd, undefined, { failClosedOnUnverified }),
                    ),
                  )
            ).pipe(
              Effect.flatMap((refreshed) =>
                resolveTarget({
                  ...input,
                  providers: withWorkspaceModels(refreshed, input.cwd, workspaceModelOptions),
                }),
              ),
            ),
        ),
      );
    },
  );

  const isDelegationEffort = (option: ProviderOptionSelection) =>
    /(?:effort|thought_level|thinking)$/i.test(option.id);

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly requireUnambiguousModel?: boolean;
    readonly skipInheritedEffort?: boolean;
    /** Receipt replays bypass current settings because they start no work. Dispatch must reuse the checked command ID. */
    readonly skipProjectEnablementFilter?: boolean;
    /** A retry replays its accepted command; refusing it here would lose that replay. */
    readonly skipAgentModeRefusal?: boolean;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    let instanceId = requestedInstanceId;

    if (instanceId === undefined && requestedDriver !== undefined) {
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject =
          input.skipProjectEnablementFilter === true ||
          (yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.parent.thread.projectId,
            instanceId: candidate.instanceId,
          }));
        if (enabledForProject) {
          instanceId = candidate.instanceId;
          break;
        }
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : `No instance of driver ${requestedDriver} is enabled for this project.`,
        );
      }
    }
    instanceId ??= input.parent.thread.modelSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const inheritedSelection = input.parent.thread.modelSelection;
    const requestedModel = input.target?.model;
    if (
      input.requireUnambiguousModel &&
      requestedModel === undefined &&
      instanceId !== inheritedSelection.instanceId &&
      provider.models.length > 1
    ) {
      return yield* failure(
        "model_unavailable",
        "Multiple models are available. Select one explicitly.",
      );
    }
    const antigravityTarget =
      requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
    const model =
      antigravityTarget?.model ??
      requestedModel ??
      (instanceId === inheritedSelection.instanceId
        ? inheritedSelection.model
        : provider.models[0]?.slug);
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    const optionCatalogModel =
      requestedModel === undefined
        ? undefined
        : modelCatalogSwitchedByOptions(provider, model, input.target?.options);
    if (
      optionCatalogModel === undefined &&
      (requestedModel !== undefined || hasWorkspaceModelInventoryConstraint(provider))
    ) {
      yield* requireAdvertisedModel(provider, model);
    }
    const advertised = advertisedModel(provider, model);
    const altModels = alternateNewWorktreeWorkspaceModels.get(provider);
    const altModel =
      altModels === undefined
        ? undefined
        : advertisedModel({ ...provider, models: altModels }, model);
    const validatedOptions = yield* validateModelOptionsWithDescriptors(
      provider,
      model,
      input.target?.options,
      optionCatalogModel,
    );
    const requestedOptions = validatedOptions.options;
    const matchedDescriptors = validatedOptions.descriptors;
    if (input.skipAgentModeRefusal !== true) {
      yield* refuseAgentModePick({
        callerRuntimeMode: input.parent.thread.runtimeMode,
        picked: requestedOptions,
        descriptors: [
          ...(matchedDescriptors ?? []),
          ...(altModel?.capabilities?.optionDescriptors ?? []),
        ],
        held:
          instanceId === input.parent.thread.modelSelection.instanceId
            ? input.parent.thread.modelSelection.options
            : undefined,
      });
    }

    const inheritsOptions =
      instanceId === inheritedSelection.instanceId &&
      (advertised?.slug ?? model) ===
        (advertisedModel(provider, inheritedSelection.model)?.slug ?? inheritedSelection.model);
    // R60: Filter inherited options against the EXACT single candidate descriptor set that
    // validated `requestedOptions` (or the alternate copy when no explicit options were passed and
    // it preserves the parent's full option set) so final selections never mix incompatible options.
    let inheritanceDescriptors = matchedDescriptors;
    if (
      inheritsOptions &&
      requestedOptions === undefined &&
      altModel?.capabilities?.optionDescriptors !== undefined &&
      inheritedSelection.options !== undefined &&
      inheritedSelection.options.length > 0
    ) {
      const altDescriptors = altModel.capabilities.optionDescriptors;
      const primaryNormalized = withLegacyUltracodeEffort(
        matchedDescriptors,
        inheritedSelection.options,
      );
      const altNormalized = withLegacyUltracodeEffort(altDescriptors, inheritedSelection.options);
      if (
        primaryNormalized !== undefined &&
        altNormalized !== undefined &&
        invalidOptionSelections(primaryNormalized, matchedDescriptors).length > 0 &&
        invalidOptionSelections(altNormalized, altDescriptors).length === 0
      ) {
        inheritanceDescriptors = altDescriptors;
      }
    }
    let options = inheritsOptions
      ? knownOptions(
          withLegacyUltracodeEffort(inheritanceDescriptors, inheritedSelection.options),
          inheritanceDescriptors,
        )
      : undefined;
    if (input.skipInheritedEffort && options?.some(isDelegationEffort)) {
      options = options.filter((option) => !isDelegationEffort(option));
    }
    if (requestedOptions !== undefined || antigravityTarget !== undefined) {
      const selections = new Map(
        (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
        selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of requestedOptions ?? []) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      driver: provider.driver,
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const owner = yield* threadManagement
      .findAppOwnedTaskThreadId(taskId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (owner !== null && owner !== scope.thread.threadId) {
      return yield* failure(
        "task_not_found",
        `Delegated task ${taskId} belongs to thread ${owner}, not thread ${scope.thread.threadId}. ` +
          "Only the thread that delegated a task can check or cancel it.",
      );
    }
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal = false,
    acknowledgementOperation = "task-status-acknowledge",
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    yield* requireCapability(scope);
    const task = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    if (task === undefined || (task.childThreadId === null && task.remoteChild === undefined)) {
      return yield* taskNotFound(scope, taskId);
    }
    if (task.childThreadId === null) {
      return yield* readRemoteTask(scope, task, waitTimedOut, acknowledgeTerminal);
    }
    const childControls = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const childRun = delegatedTaskRun(childControls, task);
    const progress = delegatedTaskProgress(childControls, {
      unsettled: task.result === null && task.cancelledRunId === undefined,
    });
    const followupRuns =
      childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(childControls, task.id) : undefined;
    const taskResultRun =
      followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const heldForRestart =
      task.result === null &&
      taskWorkState === "result_available" &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(Effect.mapError(threadManagementFailure)));
    const terminalRun = latestTerminalResultRun(
      childControls,
      childRun,
      heldForRestart ? taskResultRun : undefined,
    );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      task.result === null && taskResultRun !== undefined
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [
      ...new Set(
        [taskResultRun?.id, terminalRun?.id, ...reportRuns.map((run) => run.id)].filter(
          (id): id is RunId => id !== undefined,
        ),
      ),
    ];
    const resultRecords = yield* threadManagement
      .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: resultRunIds,
        turnItemRunIds: resultRunIds,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const childProjection = {
      ...childControls,
      messages: [...childControls.messages, ...resultRecords.messages],
      turnItems: resultRecords.turnItems,
    };
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        { ...childProjection, runs: run.id === taskResultRun?.id ? reportRuns : [] },
        run,
      ).text;
    const workState =
      task.result !== null ? "result_available" : heldForRestart ? "working" : taskWorkState;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? // A cancelled task's finished turn settles it as interrupted.
            task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : runStatus === "queued" || runStatus === "starting"
            ? runStatus
            : "running";
    const derivedResult =
      task.result !== null
        ? task.result
        : taskResultRun !== undefined && isTerminalTaskStatus(status)
          ? resultText(taskResultRun)
          : null;
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childProjection, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const latestTerminalSummary = canExposeTaskRunResult(terminalRun)
      ? terminalRun.id === childRun?.id
        ? derivedResult
        : resultText(terminalRun)
      : null;
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const result = {
      taskId: task.id,
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      workState,
      hasPendingChildRuns: hasPendingChildRuns(childProjection, childRun),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary: derivedResult,
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null,
      latestTerminalSummary: latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      pendingApproval:
        isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
          ? null
          : pendingTaskApproval(childControls, task.id, childRun),
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
    const response: OrchestratorMcpDelegateTaskResult =
      endsTaskWait(result) || task.completionDelivery?.state === "disposed"
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    if (
      acknowledgeTerminal &&
      isTerminalTaskStatus(status) &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      const acknowledgementRequestKey = yield* requestKey(undefined);
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: acknowledgementRequestKey,
            operation: acknowledgementOperation,
          }),
          parentThreadId: scope.thread.threadId,
          taskId,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    return response;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const upgradeWake = threadManagement
      .dispatch({
        type: "delegated_task.wake-policy",
        commandId: stableCommandId({
          scope,
          requestKey: wakePolicyRequestKey,
          operation: "delegate-task-wake-policy",
        }),
        parentThreadId: scope.thread.threadId,
        taskId,
        completionWake: "always",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome:
              error._tag === "OrchestratorCommandPreviouslyRejectedError"
                ? "previously_rejected"
                : "dispatch_failed",
            error,
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
            taskId,
            outcome: "defect",
            cause,
          }),
        ),
      );
    const delivered = (waited: Option.Option<OrchestratorMcpDelegateTaskResult>) =>
      Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);
    // The finalizer runs uninterruptibly, and only the wait and the fallback read are
    // restored, so a cancel just before or after the wait still upgrades without the read
    // acknowledging a result the caller never receives.
    const waited = yield* restore(waitForTask(scope, taskId, requestedTimeoutMs)).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
      ),
    );
    if (Option.isSome(waited) && delivered(waited)) return waited.value;
    return yield* restore(readTask(scope, taskId, Option.isNone(waited), true));
  });

  /**
   * A task that runs in a linked environment, answered from its row here:
   * the follower records its result once its thread there ends.
   */
  const readRemoteTask = Effect.fn("OrchestratorMcpService.readRemoteTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
    acknowledgeTerminal: boolean,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? (yield* remoteDelegation.runStatus(scope, task)) === "starting"
          ? "starting"
          : "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    if (
      acknowledgeTerminal &&
      terminal &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
      const observingRun = ThreadManagementService.latestActiveRun({
        runs: parentProjection.runs.filter(
          (run) => run.providerInstanceId === scope.thread.providerInstanceId,
        ),
      });
      yield* threadManagement
        .dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: stableCommandId({
            scope,
            requestKey: yield* requestKey(undefined),
            operation: "task-status-acknowledge",
          }),
          parentThreadId: scope.thread.threadId,
          taskId: task.id,
          observedByRunId: observingRun?.id ?? null,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
            ),
          ),
        );
    }
    return {
      taskId: task.id,
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      summary: task.result,
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: terminal ? task.result : null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (
      scope: McpThreadInvocationScope,
      taskId: NodeId,
      _requestedTimeoutMs: number | undefined,
    ) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* readTask(scope, taskId, false, true);
      if (endsTaskWait(initial)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  event.type !== "subagent.updated" ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => readTask(scope, taskId, false, true)),
        Stream.filter(endsTaskWait),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, requestedTimeoutMs) => {
      const timeoutMs = Math.min(
        MAX_WAIT_TIMEOUT_MS,
        Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
      );
      return effect.pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.map(Option.flatten),
      );
    },
  );

  const readAcceptedTask = Effect.fn("OrchestratorMcpService.readAcceptedTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    input: Pick<OrchestratorMcpDelegateTaskInput, "mode" | "timeoutMs">,
  ) {
    if (input.mode !== "wait") return yield* readTask(scope, taskId);
    const waited = yield* waitForTask(scope, taskId, input.timeoutMs);
    return Option.isSome(waited) ? waited.value : yield* readTask(scope, taskId, true, true);
  });

  const refExists = (cwd: string, revision: string) =>
    gitDriver.resolveCommit({ cwd, revision }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const resolveScheduledTaskBaseRef = Effect.fn(
    "OrchestratorMcpService.resolveScheduledTaskBaseRef",
  )(function* (cwd: string) {
    const remoteName = yield* gitDriver
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    const conventional = ["main", "master"];
    if (remoteName !== null) {
      const remoteDefault = yield* gitDriver
        .resolveDefaultBranchName(cwd, remoteName)
        .pipe(Effect.orElseSucceed(() => null));
      // Fetch does not update a recorded HEAD, so it can outlive the branch it names.
      for (const branch of remoteDefault === null
        ? conventional
        : [remoteDefault, ...conventional]) {
        // Launch resolves a bare name through a local branch's upstream, or else assumes `origin`.
        if (yield* refExists(cwd, `refs/remotes/${remoteName}/${branch}`)) {
          return `${remoteName}/${branch}`;
        }
      }
    }
    // Local-only repositories, or a remote with neither a usable HEAD nor a conventional branch.
    for (const branch of conventional) {
      if (yield* refExists(cwd, `refs/heads/${branch}`)) return branch;
    }
    return "main";
  });

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    return {
      type: "worktree" as const,
      baseRef: yield* resolveScheduledTaskBaseRef(workspaceRoot),
      startFromOrigin: true,
    };
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    },
  );

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = Effect.fn("OrchestratorMcpService.summarizeScheduledTask")(
    function* (
      scope: McpInvocationScope,
      caller: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
        readonly limits: {
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        };
      },
      task: ScheduledTask,
    ) {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
      );
    },
  );

  const requireScheduledTaskWithinLimits = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskWithinLimits",
  )(function* (
    task: ScheduledTask,
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ) {
    for (const modes of yield* scheduledTaskRunModes(task)) {
      yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
    }
  });

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = Effect.fn("OrchestratorMcpService.loadScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Effect.fn.Return<ScheduledTask, OrchestratorMcpFailure> {
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    yield* requireScheduledTaskWithinLimits(task, limits);
    return task;
  });

  return OrchestratorMcpService.of({
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const projectId = yield* resolveProjectTarget(parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside a T3 thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      const modelSelection =
        parent?.thread.modelSelection ?? (yield* projectDefaultModelSelection(project));
      const derivedTitle = promptTitle(input.prompt);
      const title =
        firstLineTitle(input.title) ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task");
      // Scope the idempotency key by provider session so two callers
      // reusing the same clientRequestId cannot collide on one task row.
      const commandId =
        input.clientRequestId === undefined
          ? undefined
          : stableCommandId({
              scope,
              requestKey: input.clientRequestId,
              operation: "schedule-task",
            });
      const upsertInput: ScheduledTaskUpsertInput = {
        title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId,
        threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
        threadMode: input.freshSession
          ? "fresh_session"
          : bindToCurrentThread
            ? "continue"
            : "new_thread",
        workspaceStrategy: yield* scheduledTaskWorkspaceStrategy(bindToCurrentThread, projectId),
        modelSelection,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        createdBy: "agent",
        creationSource: "mcp",
        ...(commandId === undefined ? {} : { commandId }),
      };
      // A replayed key rewrites the task it created, which its user may since have raised or
      // rebound: that is an edit of the task as it now stands.
      if (commandId !== undefined) {
        const replayedId = ScheduledTaskService.scheduledTaskIdForCommand(commandId);
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
            ),
          );
        const replayed = tasks.find((candidate) => candidate.id === replayedId);
        if (replayed !== undefined) yield* requireScheduledTaskWithinLimits(replayed, limits);
      }
      const { task } = yield* scheduledTasks
        .upsert(upsertInput)
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(scope, { parent, limits }, task);
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent } = yield* loadCaller(scope, []);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        return {
          tasks: tasks
            .filter(
              (task) =>
                (projectId === undefined || task.projectId === projectId) &&
                (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
            )
            .map((task) => scheduledTaskSummary(task, false)),
        };
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a T3 thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        // A save keeps a bound thread unless the task goes back to new threads, so this pair
        // would leave runs in the old thread.
        if (
          input.bindToCurrentThread === false &&
          input.freshSession === true &&
          existing.threadId !== null
        ) {
          return yield* failure(
            "invalid_request",
            "To move this task to a new thread with fresh sessions, first unbind it with bindToCurrentThread: false, then set freshSession: true in a second call.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        // Reset the workspace only when the binding flips, so unbinding cannot leave runs in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          requireExisting: true,
          title: firstLineTitle(input.title) ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          threadMode:
            input.freshSession === undefined && input.bindToCurrentThread === undefined
              ? scheduledTaskThreadMode(existing)
              : (input.freshSession ??
                  (input.bindToCurrentThread !== false &&
                    scheduledTaskThreadMode(existing) === "fresh_session"))
                ? "fresh_session"
                : threadId === null &&
                    (input.bindToCurrentThread === false ||
                      scheduledTaskThreadMode(existing) === "new_thread")
                  ? "new_thread"
                  : "continue",
          workspaceStrategy,
          modelSelection: existing.modelSelection,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Asking for a secret requires an active run owned by this MCP provider session.",
        );
      }
      if (input.delivery === "canix" || input.canix !== undefined) {
        if (input.delivery !== "canix" || input.canix === undefined) {
          return yield* failure(
            "invalid_request",
            'delivery: "canix" and `canix` must be given together.',
          );
        }
        if (input.fields !== undefined || input.value !== undefined) {
          return yield* failure(
            "invalid_request",
            'delivery: "canix" takes one user-entered secret and cannot be combined with `fields` or `value`.',
          );
        }
        if (
          parent.thread.runtimeMode !== "full-access" ||
          parent.thread.interactionMode !== "default"
        ) {
          return yield* failure(
            "capability_denied",
            "Registering a Canix secret requires a full-access, default-mode thread.",
          );
        }
        const canixStatus = yield* secretRequests.canixStatus();
        if (!canixStatus.configured) {
          return yield* failure(
            "capability_denied",
            "Canix secret registration is not configured on this server.",
          );
        }
        let canonicalCanix = input.canix;
        if (input.canix.verifyUrl !== undefined) {
          const canonicalVerifyUrl = canonicalizeCanixVerifyUrl(input.canix.verifyUrl);
          if (canonicalVerifyUrl === null) {
            return yield* failure(
              "invalid_request",
              "verifyUrl must be a valid https:// URL without credentials, query, fragment, whitespace, or backslashes.",
            );
          }
          canonicalCanix = { ...input.canix, verifyUrl: canonicalVerifyUrl };
        }
        const runId = run.id;
        const nodeId = run.rootNodeId;
        const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
        const turnItemId = TurnItemId.make(
          `turn-item:canix-secret-request:${stablePart(threadId)}:${stablePart(key)}`,
        );
        const environmentLabel = canixStatus.environmentLabel;
        const recordCanix = (canixStatus: "pending" | "cancelled") =>
          threadManagement
            .dispatch({
              type: "canix_secret_request.record",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `canix-secret-${canixStatus}`,
              }),
              threadId,
              runId,
              nodeId,
              turnItemId,
              label: input.label,
              reason: input.reason,
              ...(input.url === undefined ? {} : { url: input.url }),
              ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
              canix: canonicalCanix,
              ...(environmentLabel === undefined ? {} : { environmentLabel }),
              canixStatus,
            })
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Could not record the Canix secret request: ${errorMessage(error)}`,
                ),
              ),
            );
        const closeCard = recordCanix("cancelled").pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not close a Canix secret request card", {
              error: error.message,
            }),
          ),
        );
        const readSettledCanixCard = () =>
          threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["canix_secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "canix_secret_request" &&
                  (item.canixStatus === "registered" ||
                    item.canixStatus === "declined" ||
                    item.canixStatus === "failed")
                  ? item
                  : undefined;
              }),
              Effect.orElseSucceed(() => undefined),
            );
        const answered = yield* Effect.acquireUseRelease(
          recordCanix("pending"),
          () =>
            Effect.gen(function* () {
              const waited = yield* Effect.gen(function* () {
                while (true) {
                  const projection = yield* threadManagement
                    .getThreadRecords(threadId, ["runs", "turnItems"], {
                      turnItemTypes: ["canix_secret_request"],
                      messageRoles: [],
                    })
                    .pipe(
                      Effect.mapError((error) =>
                        failure(
                          "orchestration_error",
                          `Unable to read the Canix secret request: ${errorMessage(error)}`,
                        ),
                      ),
                    );
                  const item = projection.turnItems.find(
                    (candidate) => candidate.id === turnItemId,
                  );
                  if (item?.type === "canix_secret_request" && item.canixStatus !== "pending") {
                    return item;
                  }
                  const current = projection.runs.find((candidate) => candidate.id === runId);
                  if (
                    current === undefined ||
                    ThreadManagementService.isTerminalRunStatus(current.status) ||
                    current.rootNodeId !== nodeId
                  ) {
                    yield* recordCanix("cancelled");
                    return undefined;
                  }
                  yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
                }
              }).pipe(
                Effect.timeoutOption(
                  Duration.millis(
                    Math.min(
                      input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
                      MAX_SECRET_REQUEST_TIMEOUT_MS,
                    ),
                  ),
                ),
              );
              if (Option.isSome(waited)) return waited;
              // Let a registration already in flight finish before cancelling on timeout.
              yield* secretRequests.awaitCanixInFlight({ threadId, turnItemId });
              const settled = yield* readSettledCanixCard();
              return settled === undefined ? Option.none() : Option.some(settled);
            }),
          (_, exit) =>
            Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard,
        );
        const settledItem = Option.isSome(answered)
          ? answered.value
          : yield* readSettledCanixCard();
        const status =
          settledItem === undefined
            ? Option.isSome(answered)
              ? ("cancelled" as const)
              : ("timed_out" as const)
            : settledItem.canixStatus === "pending"
              ? ("timed_out" as const)
              : settledItem.canixStatus;
        yield* Effect.annotateCurrentSpan({ "secret_request.status": `canix_${status}` });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: `canix_${status}` });
        if (status === "registered" && settledItem?.receipt?.outcome === "registered") {
          const { receipt } = settledItem;
          return {
            status: "registered" as const,
            path: receipt.path,
            committedSha: receipt.committedSha,
            verify: receipt.verify,
            rekey: receipt.rekey,
            ...(receipt.opsId === undefined ? {} : { opsId: receipt.opsId }),
            ...(receipt.rekey === "pending"
              ? { note: "Committed successfully; rekey is still required." }
              : {}),
          };
        }
        if (status === "failed" && settledItem?.receipt?.outcome === "commit_failed") {
          return {
            status: "commit_failed" as const,
            path: settledItem.receipt.path,
            code: "commit_failed" as const,
            note: settledItem.receipt.message,
          };
        }
        if (status === "failed" && settledItem?.receipt?.outcome === "uncertain") {
          return {
            status: "uncertain" as const,
            path: settledItem.receipt.path,
            code: settledItem.receipt.code,
            note: settledItem.receipt.message,
          };
        }
        if (status === "failed" || status === "registered") {
          return {
            status: "uncertain" as const,
            path: canixSecretPath(canonicalCanix),
            code: "invalid_output" as const,
            note: "Registration finished without a durable receipt. Inspect the repository before retrying.",
          };
        }
        return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      }
      if (
        input.fields !== undefined &&
        (input.value !== undefined || input.delivery === "secretRef")
      ) {
        return yield* failure(
          "invalid_request",
          '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
        );
      }
      const delivery = input.fields === undefined ? input.delivery : "file";
      // A secret the user already pasted needs no card: it goes straight to a file.
      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: yield* requestKey(input.clientRequestId),
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file };
      }
      const runId = run.id;
      const nodeId = run.rootNodeId;
      const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
      const turnItemId = TurnItemId.make(
        `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
      );
      const record = (secretStatus: "pending" | "cancelled") =>
        threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `secret-${secretStatus}`,
            }),
            threadId: threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            ...(input.url === undefined ? {} : { url: input.url }),
            ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
            ...(delivery === "file" ? { delivery: "file" as const } : {}),
            ...(input.fields === undefined ? {} : { fields: input.fields }),
            secretStatus,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not record the secret request: ${errorMessage(error)}`,
              ),
            ),
          );
      // Only this call can hand the agent its ref, so the card must not
      // outlive it: a timeout, a failed wait or an aborted call closes it as
      // cancelled.
      const closeCard = record("cancelled").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a secret request card", { error: error.message }),
        ),
      );

      const answered = yield* Effect.acquireUseRelease(
        record("pending"),
        () =>
          Effect.gen(function* () {
            while (true) {
              const projection = yield* threadManagement
                .getThreadRecords(threadId, ["runs", "turnItems"], {
                  turnItemTypes: ["secret_request"],
                  messageRoles: [],
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to read the secret request: ${errorMessage(error)}`,
                    ),
                  ),
                );
              const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
              if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                return item.secretStatus;
              }
              const current = projection.runs.find((candidate) => candidate.id === runId);
              if (
                current === undefined ||
                ThreadManagementService.isTerminalRunStatus(current.status)
              ) {
                yield* record("cancelled");
                return "cancelled" as const;
              }
              // A steering restart replaced the run's root, so this request belonged to
              // the superseded attempt: its card can never be answered into that attempt,
              // and the call must stop blocking the agent's turn.
              if (current.rootNodeId !== nodeId) {
                yield* record("cancelled");
                return "cancelled" as const;
              }
              yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
            }
          }).pipe(
            Effect.timeoutOption(
              Duration.millis(
                Math.min(
                  input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
                  MAX_SECRET_REQUEST_TIMEOUT_MS,
                ),
              ),
            ),
          ),
        (_, exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard),
      );
      const status = Option.isSome(answered)
        ? answered.value
        : yield* threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "secret_request" &&
                  (item.secretStatus === "saved" || item.secretStatus === "declined")
                  ? item.secretStatus
                  : ("timed_out" as const);
              }),
              Effect.orElseSucceed(() => "timed_out" as const),
            );
      yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (delivery === "file") {
        const saved = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, ...saved };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId: threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, []);
      const confined = scope.toolPolicy === "scoped-coordinator";
      const cwd = !parent || confined ? undefined : yield* parentWorkspaceCwd(parent);
      const available = yield* loadProviders;
      const machineProviders = confined
        ? available
            .filter((p) => p.instanceId === parent?.thread.modelSelection.instanceId)
            .map((p) => ({
              ...p,
              models: p.models.filter((m) => m.slug === parent?.thread.modelSelection.model),
            }))
        : available;
      // R48 + R49: Check all enabled providers through the registry's provenance/TTL freshness path
      // and consume the ownership-filtered rows directly instead of reloading raw `getProviders`.
      const enabledProviders =
        cwd === undefined ? [] : machineProviders.filter((provider) => provider.enabled);
      const validatedProviders =
        cwd !== undefined
          ? yield* scanWorkspaces(
              machineProviders,
              enabledProviders.map((provider) => provider.instanceId),
              cwd,
              { matchProvider: () => true },
            )
          : machineProviders;
      const providers = withWorkspaceModels(validatedProviders, cwd);
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const inherited = parent?.thread.modelSelection;
      const searchTerms = input.search?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      const readOnlyProfiles = new Map<string, IsolationProfile>();
      const scopedProfiles = new Map<string, IsolationProfile>();
      if (
        parent?.thread.paperclipPolicy === undefined &&
        (!scope.thread?.subagent || confined) &&
        Option.isSome(fileSystemOption) &&
        Object.hasOwn(threadLaunch, "core") &&
        threadLaunch.core
      ) {
        for (const provider of machineProviders) {
          if (provider.driver !== "ohmypi" || !provider.enabled) continue;
          const scoped = yield* isolationProfile(provider.instanceId, "scopedProfile");
          if (scoped && provider.models.some((model) => model.slug === scoped.model))
            scopedProfiles.set(provider.instanceId, scoped);
          if (confined) continue;
          const profile = yield* isolationProfile(provider.instanceId, "readOnlyProfile");
          if (profile && provider.models.some((model) => model.slug === profile.model))
            readOnlyProfiles.set(provider.instanceId, profile);
        }
      }
      return {
        parentThreadId: parent?.thread.id ?? null,
        inheritedProviderInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        inheritedOptions:
          knownOptions(
            inherited?.options,
            providers
              .find((provider) => provider.instanceId === inherited?.instanceId)
              ?.models.find((model) => model.slug === inherited?.model)?.capabilities
              ?.optionDescriptors,
          ) ?? [],
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        providers: providers.map((provider) => {
          // Snapshots list instances any project enables; delegate_task checks the caller's project.
          const enabledForCaller =
            parent === undefined ||
            resolveProjectProviderInstanceEnabled(
              settings,
              parent.thread.projectId,
              provider.instanceId,
            );
          const constraints = [
            ...providerConstraints(
              enabledForCaller ? provider : { ...provider, enabled: false },
              orchestrationCapableInstanceIds.has(provider.instanceId),
            ),
          ];
          if (scope.thread?.subagent && !scope.thread.coordinator)
            constraints.push("DELEGATION_DENIED");
          const isFavorite = (model: ServerProviderModel) =>
            (settings.favorites ?? []).some(
              (favorite) =>
                favorite.provider === provider.instanceId && favorite.model === model.slug,
            );
          const { listed, omitted } = listCapabilityModels({
            provider,
            preferences: settings.providerModelPreferences?.[provider.instanceId],
            searchTerms,
            isPinned: (model) =>
              model.isCustom ||
              (inherited?.instanceId === provider.instanceId && inherited.model === model.slug) ||
              isFavorite(model),
          });
          return {
            providerInstanceId: provider.instanceId,
            driverKind: provider.driver,
            displayName: provider.displayName ?? null,
            models: constraints.length
              ? []
              : listed.map((model) => {
                  const options = model.capabilities?.optionDescriptors ?? [];
                  const scoped = scopedProfiles.get(provider.instanceId);
                  const canScope = scoped?.model === model.slug;
                  const profile = canScope ? scoped : readOnlyProfiles.get(provider.instanceId);
                  const reviewerEfforts = profile && isolationEfforts(profile, true);
                  const readOnlyIsolation =
                    profile?.model === model.slug && reviewerEfforts
                      ? {
                          localOnly: true as const,
                          ...(!canScope ||
                          (!confined &&
                            (scoped.readOnlyRoot !== undefined ||
                              scoped.worktreeRoot !== undefined))
                            ? { existingWorktree: true as const }
                            : {}),
                          efforts: reviewerEfforts,
                          defaultEffort: profile.defaultEffort,
                        }
                      : undefined;
                  const scopedIsolation =
                    canScope && scoped
                      ? {
                          localOnly: true as const,
                          efforts: scoped.efforts,
                          defaultEffort: scoped.defaultEffort,
                        }
                      : undefined;
                  return {
                    id: model.slug,
                    ...(readOnlyIsolation ? { readOnlyDelegation: readOnlyIsolation } : {}),
                    ...(scopedIsolation ? { scopedDelegation: scopedIsolation } : {}),
                    ...(model.name.toLowerCase() === model.slug.toLowerCase()
                      ? {}
                      : { label: model.name }),
                    ...(options.length === 0
                      ? {}
                      : { options: options.map(capabilityModelOption) }),
                    ...(isFavorite(model) ? { favorite: true as const } : {}),
                  };
                }),
            ...(constraints.length || omitted === 0 ? {} : { omittedModels: omitted }),
            ...(provider.supportedRuntimeModes === undefined ||
            provider.supportedRuntimeModes.length === 0
              ? {}
              : { runtimeModes: [...provider.supportedRuntimeModes] }),
            canRunChildTask: constraints.length === 0,
            canRunCrossProviderChildTask: constraints.length === 0,
            constraints: [...constraints],
          };
        }),
        features: {
          appOwnedSubagents: true,
          asyncPolling: true,
          cancellation: true,
          batchThreadCreation: !confined,
          threadManagement: !confined,
          incrementalThreadRead: !confined,
          scheduledTasks: !confined,
          maxBatchThreads: 20,
        },
      };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(
      function* (callerScope, request) {
        const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
        if (parent.thread.paperclipPolicy?.taskSnapshot !== undefined) {
          return yield* failure(
            "capability_denied",
            "This Paperclip implementation cannot delegate.",
          );
        }
        const core =
          Object.hasOwn(threadLaunch, "core") && threadLaunch.core
            ? yield* threadLaunch.core
            : undefined;
        const nested =
          scope.thread.subagent ||
          parent.thread.lineage?.relationshipToParent === "subagent" ||
          !!parent.thread.delegatedFrom;
        const refusal = (error: unknown) => failure("capability_denied", errorMessage(error));
        if (
          nested &&
          (!core ||
            (yield* core.ledger.task(parent.thread.id).pipe(Effect.mapError(refusal)))?.role !==
              "coordinator")
        ) {
          return yield* failure("capability_denied", "DELEGATION_DENIED");
        }
        const owner =
          nested && core
            ? yield* core.checkDelegatedRuntime(parent.thread.id).pipe(Effect.mapError(refusal))
            : undefined;
        if ((scope.toolPolicy === "scoped-coordinator") !== (owner?.scope?.role === "coordinator"))
          return yield* failure("capability_denied", "DELEGATION_DENIED");
        const batch = request.children;
        if (batch && (!core || batch.length < 1 || batch.length > 32 || request.mode === "wait")) {
          return yield* failure(
            "invalid_request",
            "Expected 1–32 asynchronous children and a durable delegation service.",
          );
        }
        const cannotEnforce = () =>
          failure(
            "capability_denied",
            "The provider cannot enforce this scope. Use a local scopedDelegation model for existing paths or a readOnlyDelegation model for read_only.",
          );
        if (
          batch &&
          request.writeScope &&
          !isUnrestrictedWriteScope(request.writeScope) &&
          batch.some(
            (child) => !child.writeScope || digest(child.writeScope) !== digest(request.writeScope),
          )
        )
          return yield* cannotEnforce();
        const dispatchKey = yield* requestKey(request.clientRequestId);
        const prepare = Effect.fn("OrchestratorMcpService.prepareChild")(function* (
          input: OrchestratorMcpDelegateTaskInput,
        ) {
          const reviewer = input.role === "review" || input.role === "reviewer";
          const role: Child["role"] =
            input.role === "coordinator" ? "coordinator" : reviewer ? "reviewer" : "leaf";
          const writeScope = input.writeScope;
          const readOnly = writeScope?.isolation === "read_only";
          const restricted = writeScope && !isUnrestrictedWriteScope(writeScope);
          if (
            (input.isolation === "existing_worktree") !== (input.worktreePath !== undefined) ||
            (input.worktreePath !== undefined && (!readOnly || nested))
          )
            return yield* failure(
              "invalid_request",
              "Use isolation 'existing_worktree' with worktreePath and a local read_only scope.",
            );
          if (nested && (role === "coordinator" || (reviewer && (!owner || !readOnly))))
            return yield* failure("capability_denied", "DELEGATION_DENIED");
          const title = firstLineTitle(input.title);
          const environmentId =
            input.target === undefined
              ? undefined
              : PeerForwarding.remoteTarget(callerScope, input.target.environmentId);
          const inherited = parent.thread.modelSelection;
          const instanceId = input.target?.providerInstanceId ?? inherited.instanceId;
          // Resolve before profile and policy checks, keeping the original request for retries.
          let requestedTarget = input.target;
          if (
            environmentId === undefined &&
            requestedTarget?.model &&
            OMP_NEON_ALIAS.test(requestedTarget.model)
          ) {
            const provider = (yield* loadProviders).find((p) => p.instanceId === instanceId);
            if (
              provider?.driver === "ohmypi" &&
              !advertisedModel(provider, requestedTarget.model) &&
              provider.models.some((candidate) => candidate.slug === OMP_NEON)
            ) {
              requestedTarget = { ...requestedTarget, model: OMP_NEON };
            }
          }
          const model = requestedTarget?.model ?? inherited.model;
          if (
            owner &&
            (!restricted ||
              model !== owner.model ||
              instanceId !== owner.instanceId ||
              (input.target?.projectId ?? parent.thread.projectId) !== owner.projectId)
          )
            return yield* cannotEnforce();
          if (
            restricted &&
            (!core ||
              (nested && !owner) ||
              parent.thread.paperclipPolicy !== undefined ||
              environmentId !== undefined ||
              input.isolation === "worktree" ||
              input.grantRef ||
              (readOnly
                ? writeScope.paths.length !== 0 || role === "coordinator"
                : reviewer ||
                  writeScope.isolation !== "shared_workspace" ||
                  !writeScope.paths.length ||
                  writeScope.paths.length > 128) ||
              (input.target?.options?.length ?? 0) > 1 ||
              input.target?.options?.some(({ id }) => id !== "thinking"))
          )
            return yield* cannotEnforce();
          const resolveProfile = Effect.fnUntraced(function* () {
            if (!restricted) return;
            const scoped = yield* isolationProfile(instanceId, "scopedProfile");
            if (scoped?.model === model) return { profile: scoped, scoped: true };
            if (readOnly && !owner && input.target?.providerInstanceId && input.target.model) {
              const profile = yield* isolationProfile(instanceId, "readOnlyProfile");
              if (profile?.model === model) return { profile, scoped: false };
            }
            return yield* cannotEnforce();
          });
          const route = yield* resolveProfile();
          if (input.target !== undefined && environmentId !== undefined) {
            if (
              batch ||
              nested ||
              input.role === "coordinator" ||
              input.grantRef ||
              input.target.options?.some(
                (option) => option.value === "max" || option.value === "persistent",
              )
            ) {
              return yield* failure(
                "capability_denied",
                "Remote authority cannot verify the requested delegation.",
              );
            }
            if (parent.thread.paperclipPolicy !== undefined) {
              return yield* failure(
                "capability_denied",
                "Paperclip tasks must stay in the admitted checkout.",
              );
            }
            // The task's child runs as an ordinary thread there; this thread keeps the task.
            const remote = input.target;
            const launch = Effect.gen(function* () {
              const { taskId } = yield* remoteDelegation.delegate(scope, {
                ...input,
                ...(title === undefined ? {} : { title }),
                target: { ...remote, environmentId },
              });
              return yield* input.mode === "wait"
                ? awaitTask(scope, taskId, taskId, input.timeoutMs)
                : readTask(scope, taskId, false, true);
            });
            return { child: undefined, launch };
          }
          const scoped = parent.thread.paperclipPolicy !== undefined;
          const key = input.clientRequestId ?? dispatchKey;
          const commandId = stableCommandId({ scope, requestKey: key, operation: "delegate-task" });
          const delegationFailure = (error: unknown) =>
            failure(
              "orchestration_error",
              `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
            );
          if (scoped) {
            const receipt = yield* threadManagement
              .getCommandReceipt(commandId)
              .pipe(Effect.mapError(delegationFailure));
            if (Option.isSome(receipt)) {
              if (receipt.value.status === "rejected") {
                return yield* delegationFailure({
                  detail: receipt.value.error ?? "Previously rejected.",
                });
              }
              return {
                child: undefined,
                launch: readAcceptedTask(scope, derive.delegatedTaskNode({ commandId }), input),
              };
            }
          }
          if (
            scoped &&
            (parent.thread.paperclipPolicy?.canDelegate !== true ||
              parent.thread.paperclipPolicy.rootThreadId !== parent.thread.id ||
              input.target?.providerInstanceId === undefined ||
              input.target.model === undefined ||
              !Paperclip.allowedChild(
                {
                  instanceId: input.target.providerInstanceId,
                  model: input.target.model,
                  ...(input.target.options === undefined ? {} : { options: input.target.options }),
                },
                {
                  driverKind: yield* ProviderAdapterRegistry.resolveDriverKind(
                    providerAdapters,
                    input.target.providerInstanceId,
                  ),
                },
              ))
          ) {
            return yield* failure(
              "invalid_request",
              "Paperclip requires a commissioned root coordinator and an explicit admitted leaf profile.",
            );
          }
          const projectId = input.target?.projectId ?? parent.thread.projectId;
          const crossProject = projectId !== parent.thread.projectId;
          if (scoped && (input.isolation === "worktree" || crossProject)) {
            return yield* failure(
              "capability_denied",
              "Paperclip tasks must stay in the admitted checkout.",
            );
          }
          const parentRun =
            ThreadManagementService.latestActiveRun(parent) ??
            (yield* backgroundSubagentRun(scope, parent.thread.id));
          if (
            parentRun === undefined ||
            parentRun.rootNodeId === null ||
            parentRun.providerInstanceId !== scope.thread.providerInstanceId
          ) {
            return yield* failure(
              "parent_not_active",
              "Delegated tasks require an active run owned by this MCP provider session.",
            );
          }
          const isRetryOfAcceptedDelegation =
            !scoped && (yield* threadManagement.hasReceipt(commandId));
          const childId = derive.delegatedTaskThread({ commandId });
          if (
            isRetryOfAcceptedDelegation &&
            (batch ||
              restricted ||
              (core && (yield* core.hasRestrictedScope(childId).pipe(Effect.mapError(refusal)))))
          ) {
            if (!core) return yield* failure("capability_denied", "RECONCILIATION_REQUIRED");
            const child = yield* core.accepted(childId, input).pipe(Effect.mapError(refusal));
            return {
              child: batch ? child : undefined,
              launch: readAcceptedTask(scope, derive.delegatedTaskNode({ commandId }), input),
            };
          }
          const project =
            (crossProject || restricted) && !isRetryOfAcceptedDelegation
              ? yield* requireProject(projectId)
              : undefined;
          const worktreePath =
            input.worktreePath ?? (crossProject ? null : parent.thread.worktreePath);
          const bindWorker = Effect.fnUntraced(function* (binding: typeof route) {
            if (!binding || !input.writeScope) return;
            const { profile } = binding;
            const fs = Option.getOrUndefined(fileSystemOption);
            const root = project?.workspaceRoot;
            const allowedEfforts = isolationEfforts(profile, readOnly);
            if (!fs || !root || profile.model !== model || !allowedEfforts)
              return yield* cannotEnforce();
            const cwd = worktreePath ?? root;
            const scopedReadOnly =
              binding.scoped &&
              readOnly &&
              !owner &&
              (profile.readOnlyRoot !== undefined || profile.worktreeRoot !== undefined);
            const allowedRoot = scopedReadOnly
              ? (profile.readOnlyRoot ?? profile.root)
              : profile.root;
            if (
              (binding.scoped &&
                !scopedReadOnly &&
                (worktreePath != null ||
                  !/^[^./][^/]*$/.test(cwd.slice(profile.root.length + 1)))) ||
              (root !== allowedRoot && !root.startsWith(`${allowedRoot}/`)) ||
              (yield* fs.realPath(root).pipe(Effect.mapError(cannotEnforce))) !== root
            )
              return yield* cannotEnforce();
            if (worktreePath != null) {
              const pool = readOnly && !owner ? profile.worktreeRoot : undefined;
              if (
                cwd !== allowedRoot &&
                !cwd.startsWith(`${allowedRoot}/`) &&
                !(pool && cwd.startsWith(`${pool}/`))
              )
                return yield* failure(
                  "capability_denied",
                  `The provider cannot enforce this scope: worktreePath ${cwd} is outside the configured read-only root ${allowedRoot}${pool ? ` and private worktree directory ${pool}` : ""}.`,
                );
              const realCwd = yield* fs.realPath(cwd).pipe(Effect.mapError(cannotEnforce));
              if (realCwd !== cwd)
                return yield* failure(
                  "capability_denied",
                  `The provider cannot enforce this scope: worktreePath ${cwd} resolves to ${realCwd} rather than its literal path inside ${allowedRoot}.`,
                );
              const registered = yield* gitDriver
                .listWorktreePaths(root, cwd)
                .pipe(Effect.mapError(cannotEnforce));
              if (!registered.includes(cwd))
                return yield* failure(
                  "invalid_request",
                  "worktreePath must be a current Git worktree of the selected project. See t3_worktree_list.",
                );
            }
            if (binding.scoped && !scopedReadOnly) {
              const git = `${cwd}/.git`;
              if (
                (yield* fs.realPath(git).pipe(Effect.mapError(cannotEnforce))) !== git ||
                (yield* fs.stat(git).pipe(Effect.mapError(cannotEnforce))).type !== "Directory"
              )
                return yield* cannotEnforce();
            }
            const inheritedOptions =
              model === inherited.model && instanceId === inherited.instanceId
                ? inherited.options
                : undefined;
            const effort =
              input.target?.options?.[0]?.value ??
              (binding.scoped && !readOnly
                ? inheritedOptions?.find(({ id }) => id === "thinking")?.value
                : undefined) ??
              profile.defaultEffort;
            const meta = yield* fs.stat(cwd).pipe(Effect.mapError(cannotEnforce));
            if (
              meta.type !== "Directory" ||
              Option.isNone(meta.ino) ||
              typeof effort !== "string" ||
              !allowedEfforts.includes(effort)
            )
              return yield* cannotEnforce();
            const mounts: Array<{ path: string; identity: string }> = [];
            const checked = new Set<string>();
            for (const path of input.writeScope.paths) {
              if (
                path
                  .split("/")
                  .some(
                    (part) =>
                      !part ||
                      part === "." ||
                      part === ".." ||
                      part === ".git" ||
                      part.trim() !== part,
                  ) ||
                path.length > 4096 ||
                /[\\:*?\x00[]/.test(path) ||
                mounts.some(
                  (m) =>
                    path === m.path ||
                    path.startsWith(`${m.path}/`) ||
                    m.path.startsWith(`${path}/`),
                )
              )
                return yield* cannotEnforce();
              if (owner) {
                const grant = owner.scope?.mounts.find(
                  (root) => path === root.path || path.startsWith(`${root.path}/`),
                );
                if (!grant) return yield* cannotEnforce();
                if (!checked.has(grant.path)) {
                  const current = yield* fs
                    .stat(`${cwd}/${grant.path}`)
                    .pipe(Effect.mapError(cannotEnforce));
                  if (
                    Option.isNone(current.ino) ||
                    `${current.dev}:${current.ino.value}` !== grant.identity
                  )
                    return yield* cannotEnforce();
                  checked.add(grant.path);
                }
              }
              const target = `${cwd}/${path}`;
              if ((yield* fs.realPath(target).pipe(Effect.mapError(cannotEnforce))) !== target)
                return yield* cannotEnforce();
              const entry = yield* fs.stat(target).pipe(Effect.mapError(cannotEnforce));
              if (
                Option.isNone(entry.ino) ||
                entry.dev !== meta.dev ||
                (entry.type !== "Directory" && entry.type !== "File")
              )
                return yield* cannotEnforce();
              mounts.push({ path, identity: `${entry.dev}:${entry.ino.value}` });
            }
            const providers = yield* loadProviders;
            const provider = providers.find((candidate) => candidate.instanceId === instanceId);
            const workerRuntimeMode = yield* resolveRuntimeMode(
              parent.thread.runtimeMode,
              input.runtimeMode,
              provider
                ? {
                    modelSelection: { instanceId, model: profile.model },
                    supportedRuntimeModes: provider.supportedRuntimeModes,
                  }
                : undefined,
            );
            return {
              version: 1 as const,
              threadId: childId,
              ...(binding.scoped ? { scope: { role, mounts } } : {}),
              projectId,
              ...(worktreePath != null ? { worktreeProjectRoot: root } : {}),
              cwd,
              directoryId: `${meta.dev}:${meta.ino.value}`,
              launcher: profile.launcher,
              instanceId,
              model: profile.model,
              effort,
              runtimeMode: workerRuntimeMode,
              interactionMode: yield* resolveInteractionMode(
                parent.thread.interactionMode,
                input.interactionMode,
              ),
            };
          });
          const worker = yield* bindWorker(route);
          const planChild = (sink: NonNullable<typeof core>, effort: string) =>
            sink.policy
              .plan(
                derive.delegatedTaskThread({ commandId }),
                requestedTarget?.model,
                role,
                effort,
                !!input.grantRef,
                // Only enforced isolation can attest to a read-only reviewer.
                !!worker && readOnly,
                parent.thread.id,
                Option.getOrUndefined(fileSystemOption),
              )
              .pipe(Effect.mapError(refusal));
          // Automatic routing needs an effort before it can pick a model. An
          // explicit model instead uses the effort of the resolved selection.
          const requestedEffort = input.target?.options?.find(isDelegationEffort)?.value;
          const routingEffort = requestedEffort ?? "medium";
          const routeFirst =
            !worker && input.target?.model === undefined && typeof routingEffort === "string";
          const autoPolicy =
            core && !isRetryOfAcceptedDelegation && routeFirst
              ? yield* planChild(core, routingEffort)
              : undefined;
          const plannedTarget = autoPolicy
            ? { ...input.target, model: autoPolicy.admission.plan.model }
            : worker
              ? {
                  ...input.target,
                  providerInstanceId: instanceId,
                  model,
                  options: [{ id: "thinking", value: worker.effort }],
                }
              : requestedTarget;
          const resolveChild = Effect.fn("OrchestratorMcpService.resolveChild")(function* () {
            // The sandbox does not inherit direnv or workspace-defined provider models.
            if (worker)
              return yield* resolveTarget({
                parent,
                target: plannedTarget,
                requireUnambiguousModel: true,
                providers: yield* loadProviders,
                skipInheritedEffort: true,
              });
            return yield* resolveTargetRechecking({
              parent,
              target: plannedTarget,
              requireUnambiguousModel: true,
              skipInheritedEffort: autoPolicy !== undefined && requestedEffort === undefined,
              providers: yield* loadProviders,
              cwd: project?.workspaceRoot ?? (yield* parentWorkspaceCwd(parent)),
              preserveMachineModels: !scoped && input.isolation === "worktree",
            });
          });
          const target = isRetryOfAcceptedDelegation
            ? {
                modelSelection: parent.thread.modelSelection,
                driver: undefined,
                supportedRuntimeModes: undefined,
              }
            : yield* resolveChild();
          if (
            scoped &&
            !Paperclip.allowedChild(target.modelSelection, {
              driverKind: yield* ProviderAdapterRegistry.resolveDriverKind(
                providerAdapters,
                target.modelSelection.instanceId,
              ),
            })
          ) {
            return yield* failure(
              "invalid_request",
              "The resolved model is not allowed for Paperclip delegates.",
            );
          }
          const runtimeMode = isRetryOfAcceptedDelegation
            ? parent.thread.runtimeMode
            : yield* resolveRuntimeMode(
                parent.thread.runtimeMode,
                worker ? isolatedDelegationRuntimeMode(worker) : input.runtimeMode,
                target,
              );
          const interactionMode = isRetryOfAcceptedDelegation
            ? parent.thread.interactionMode
            : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
          let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
          if (worker?.worktreeProjectRoot !== undefined) {
            workspaceStrategy = { type: "existing_worktree", worktreePath: worker.cwd };
          } else if (
            input.isolation === "worktree" &&
            !isRetryOfAcceptedDelegation &&
            crossProject
          ) {
            workspaceStrategy = { type: "worktree", baseRef: "HEAD" };
          } else if (
            input.isolation === "worktree" &&
            !isRetryOfAcceptedDelegation &&
            (yield* threadLaunch.isNonGitProject(parent.thread.projectId))
          ) {
            const repositories = yield* threadLaunch
              .childWorktreeRepositories({
                projectId: parent.thread.projectId,
                parentWorktreePath: parent.thread.worktreePath,
              })
              .pipe(
                Effect.mapError((error) =>
                  failure(
                    "invalid_request",
                    `${error.detail} Use isolation "shared" to work in the parent's folder.`,
                  ),
                ),
              );
            // A plain project folder has no commit of its own: each repository starts from the
            // parent's branch where it has it, and `HEAD` leaves it on its default branch.
            workspaceStrategy = {
              type: "worktree",
              baseRef: parent.thread.branch ?? "HEAD",
              ...(repositories === undefined ? {} : { repositories }),
            };
          } else if (input.isolation === "worktree" && !isRetryOfAcceptedDelegation) {
            const project = yield* requireProject(parent.thread.projectId);
            const base = yield* gitDriver
              .resolveCommit({
                cwd: parent.thread.worktreePath ?? project.workspaceRoot,
                revision: "HEAD",
              })
              .pipe(
                Effect.mapError(() =>
                  failure("invalid_request", "Unable to resolve the parent checkout commit."),
                ),
              );
            // Launch preparation creates the worktree from the project root, so a
            // parent checkout in another repository (such as a Git folder inside
            // Scratch) would hand it a commit it cannot find.
            if (parent.thread.worktreePath !== null) {
              yield* gitDriver
                .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
                .pipe(
                  Effect.mapError(() =>
                    failure(
                      "invalid_request",
                      `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                    ),
                  ),
                );
            }
            // Other repositories in the project can only match a branch name, so name the
            // parent's branch when it still points at the parent's commit.
            const branch = parent.thread.branch;
            const branchAtBase =
              branch !== null &&
              (yield* gitDriver
                .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
                .pipe(
                  Effect.map((resolved) => resolved.commitSha === base.commitSha),
                  Effect.orElseSucceed(() => false),
                ));
            workspaceStrategy = {
              type: "worktree",
              baseRef: branchAtBase ? branch : base.commitSha,
              startFromOrigin: false,
            };
          }
          const parentNodeId = parentRun.rootNodeId;
          const selection = target.modelSelection;
          const efforts = selection.options?.filter(isDelegationEffort);
          if (efforts && efforts.length > 1)
            return yield* failure("capability_denied", "AMBIGUOUS_EFFORT");
          const effort = ProviderRegistry.delegationEffort(target.driver, efforts?.[0]);
          if (
            worker &&
            (target.driver !== "ohmypi" ||
              selection.instanceId !== worker.instanceId ||
              selection.model !== worker.model ||
              selection.options?.length !== 1 ||
              selection.options[0]?.id !== "thinking" ||
              effort !== worker.effort ||
              runtimeMode !== isolatedDelegationRuntimeMode(worker))
          )
            return yield* cannotEnforce();
          if (
            typeof effort !== "string" ||
            (!isRetryOfAcceptedDelegation &&
              (effort === "max" || effort === "persistent") &&
              (!input.grantRef || !core))
          )
            return yield* failure("capability_denied", "AUTHORIZATION_REQUIRED");
          if (
            input.writeScope &&
            (input.writeScope.isolation === "worktree") !== (input.isolation === "worktree")
          )
            return yield* failure(
              "invalid_request",
              "Write scope and checkout isolation disagree.",
            );
          const policy =
            core && !isRetryOfAcceptedDelegation && !routeFirst
              ? yield* planChild(core, effort)
              : autoPolicy;
          if (
            policy &&
            (policy.admission.input.effort !== effort || selection.model !== plannedTarget?.model)
          )
            return yield* failure("capability_denied", "STALE_CAPABILITY");
          if (
            policy &&
            (yield* ProviderAdapterRegistry.resolveDriverKind(
              providerAdapters,
              selection.instanceId,
            )) !== policy.admission.plan.driver
          )
            return yield* failure("capability_denied", "UNVERIFIED_ROUTE");
          const child: Child = {
            id: childId,
            node: derive.delegatedTaskNode({ commandId }),
            key: input.childKey ?? key,
            route: policy?.admission.plan.route ?? digest([selection.instanceId, selection.model]),
            ...(policy ? { admission: policy.admission } : {}),
            role,
            effort,
            grant: input.grantRef ?? null,
            ...(worker ? { worker } : {}),
            permissions: worker
              ? digest({ scope: input.writeScope, worker })
              : digest({
                  projectId,
                  runtimeMode,
                  interactionMode,
                  scope: input.writeScope,
                }),
            capability: digest({ selection, modes: target.supportedRuntimeModes }),
            scope:
              input.writeScope ??
              (input.isolation === "worktree"
                ? { isolation: "worktree", paths: [] }
                : { isolation: "shared_workspace", paths: ["."] }),
            request: input,
          };
          // The command commits the child's preparing run, which only this call
          // prepares, so a caller that goes away must not stop it in between.
          const launch = Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (core && !isRetryOfAcceptedDelegation) {
                const live = yield* resolveChild();
                if (
                  (worker &&
                    digest(yield* bindWorker(yield* resolveProfile())) !== digest(worker)) ||
                  live.driver !== target.driver ||
                  digest({ selection: live.modelSelection, modes: live.supportedRuntimeModes }) !==
                    child.capability
                )
                  return yield* failure(
                    "capability_denied",
                    `Child ${child.key}: STALE_CAPABILITY`,
                  );
                yield* core.launch(parent.thread.id, child).pipe(Effect.mapError(refusal));
              }
              // ThreadManagementService.dispatch is the chokepoint for this command
              // type's own enablement check, using the same command id and its
              // receipt-replay exemption, so no separate assert runs here.
              const result = yield* threadManagement
                .dispatch({
                  type: "delegated_task.request",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  ...(crossProject ? { projectId } : {}),
                  task: policy && role === "reviewer" ? policy.prompt : taskPrompt(input),
                  ...(title === undefined ? {} : { title }),
                  modelSelection: target.modelSelection,
                  runtimeMode,
                  interactionMode,
                  ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
                  // Async delegations wake the parent on every child terminal; wait
                  // delegations deliver through the blocking tool call until `awaitTask`
                  // gives up the wait (timeout, cancelled call) and upgrades the wake.
                  completionWake: input.mode === "wait" ? "settled_only" : "always",
                })
                .pipe(
                  Effect.provideService(
                    Paperclip.AuthorizedDelegationParent,
                    scoped ? parent.thread.id : undefined,
                  ),
                  Effect.tapError((error) =>
                    core && !isRetryOfAcceptedDelegation
                      ? core.ledger.rejectLaunch(
                          parent.thread.id,
                          commandId,
                          child.id,
                          error._tag === "ThreadManagementProviderInstanceDisabledError"
                            ? "provider_disabled"
                            : error._tag === "OrchestratorThreadAboveModeLimitError" ||
                                error._tag === "OrchestratorRuntimeModeAboveCeilingError"
                              ? "runtime_mode_refused"
                              : null,
                        )
                      : Effect.void,
                  ),
                  Effect.mapError((error) =>
                    isThreadManagementError(error) &&
                    error._tag === "ThreadManagementProviderInstanceDisabledError"
                      ? threadManagementFailure(error)
                      : delegationFailure(error),
                  ),
                );
              const taskEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.origin === "app_owned",
              );
              if (taskEvent?.event.type !== "subagent.updated") {
                return yield* failure(
                  "orchestration_error",
                  "Delegated task command did not produce a task projection.",
                );
              }
              const taskId = taskEvent.event.payload.id;
              if (scoped && result.replayed === true)
                return yield* restore(readAcceptedTask(scope, taskId, input));
              const childThreadId = taskEvent.event.payload.childThreadId;
              const childRunEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "run.created" && stored.event.threadId === childThreadId,
              );
              if (
                result.replayed !== true &&
                childThreadId !== null &&
                childRunEvent?.event.type === "run.created" &&
                childRunEvent.event.payload.workspacePreparation !== undefined
              ) {
                yield* threadLaunch.prepareRun({
                  commandId,
                  threadId: childThreadId,
                  runId: childRunEvent.event.payload.id,
                });
              }
              return yield* input.mode === "wait"
                ? awaitTask(scope, taskId, key, input.timeoutMs, restore)
                : restore(readTask(scope, taskId, false, true));
            }),
          );
          return { child: isRetryOfAcceptedDelegation ? undefined : child, launch };
        });
        const plans = [];
        for (const [index, item] of (batch ?? [request]).entries()) {
          if (
            batch &&
            (!item.childKey ||
              item.mode === "wait" ||
              (!item.writeScope && item.isolation !== "worktree"))
          ) {
            return yield* failure(
              "invalid_request",
              `Child ${index}: provide childKey and a disjoint writeScope or worktree.`,
            );
          }
          plans.push(
            yield* prepare(
              batch
                ? {
                    ...request,
                    ...item,
                    children: undefined,
                    task: [request.task, item.task].filter(Boolean).join("\n\n"),
                    clientRequestId: digest([dispatchKey, item.childKey]),
                  }
                : request,
            ),
          );
        }
        const children = plans.flatMap(({ child }) => (child ? [child] : []));
        if (core && children.length) {
          yield* core
            .reserve({
              parent: parent.thread.id,
              id: stableCommandId({ scope, requestKey: dispatchKey, operation: "delegate-task" }),
              revision: parent.thread.id,
              grouped: !!batch && request.wakePolicy !== "per_child",
              children,
            })
            .pipe(Effect.mapError(refusal));
        }
        const results = yield* Effect.forEach(plans, (plan) => plan.launch);
        const first = results[0]!;
        return batch
          ? {
              ...first,
              children: results.map(({ taskId, childThreadId, status }) => ({
                taskId,
                childThreadId,
                status,
              })),
            }
          : first;
      },
    ),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (callerScope, taskId) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      return yield* readTask(scope, taskId, false, true);
    }),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      const current = yield* readTask(scope, input.taskId);
      const childThreadId = current.childThreadId;
      if (childThreadId === null) {
        // The task runs in a linked environment: its thread there is stopped through the link.
        const subagents = yield* loadTasks(scope.thread.threadId, [input.taskId]);
        const remoteTask = subagents.find(
          (task) =>
            task.id === input.taskId &&
            task.origin === "app_owned" &&
            task.remoteChild !== undefined,
        );
        if (remoteTask === undefined) {
          return yield* taskNotFound(scope, input.taskId);
        }
        return yield* remoteDelegation.cancel(scope, remoteTask, input);
      }
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
      // Cancelling stops the child and every task under it, each a write to a
      // thread its user may have raised above the parent's modes since it was
      // delegated. All of them are checked before anything is stopped.
      const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<void, OrchestratorMcpFailure> {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null && shell.deletedAt === null) {
          yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
          yield* resolveInteractionMode(
            parentProjection.thread.interactionMode,
            shell.interactionMode,
          );
        }
        const childThreadIds = yield* threadManagement
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        for (const childThreadId of childThreadIds) {
          yield* assertStoppable(childThreadId);
        }
      });
      yield* assertStoppable(childThreadId);
      const parentTask = (yield* loadTasks(scope.thread.threadId, [input.taskId])).find(
        (task) => task.id === input.taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId: input.taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs", "messages"], { messageRoles: ["user"] })
          .pipe(Effect.mapError(threadManagementFailure));
        const parentMessageIds = new Set(
          stopped.messages
            .filter((message) => message.senderThreadId === scope.thread.threadId)
            .map((message) => message.id),
        );
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (run.delegatedTaskId !== input.taskId &&
              run.id !== current.childRunId &&
              !parentMessageIds.has(run.userMessageId))
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove its queued turns, including the parent's follow-ups and held ones.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [input.taskId] },
        );
        return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId: input.taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"]);
      if (
        current.workState !== "waiting_for_children" &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some(
          (run) =>
            run.status === "queued" &&
            (run.delegatedTaskId === input.taskId || run.id === current.childRunId),
        )
      ) {
        if (yield* cancelOrphan) return { taskId: input.taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${input.taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId: input.taskId,
            cause,
          }),
        ),
      );
      return {
        taskId: input.taskId,
        status: "cancel_requested",
      };
    }),
    createThreads: Effect.fn("OrchestratorMcpService.createThreads")(
      function* (callerScope, input) {
        const { scope, parent } = yield* loadThreadCaller(callerScope, "create_threads");
        const parentRun = ThreadManagementService.latestActiveRun(parent);
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Thread creation requires an active run owned by this MCP provider session.",
          );
        }
        const parentNodeId = parentRun.rootNodeId;
        const providers = yield* loadProviders;
        const cwd = yield* parentWorkspaceCwd(parent);
        const key = yield* requestKey(input.clientRequestId);
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const commandId = stableCommandId({
                scope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              const threadId = stableThreadId({
                scope,
                requestKey: key,
                index,
              });
              const isRetryOfAcceptedCreation = yield* threadManagement.hasReceipt(commandId);
              const committedThread = isRetryOfAcceptedCreation
                ? yield* threadManagement
                    .getThreadShell(threadId)
                    .pipe(Effect.mapError(threadManagementFailure))
                : null;
              const target =
                isRetryOfAcceptedCreation && committedThread !== null
                  ? {
                      modelSelection: committedThread.modelSelection,
                      supportedRuntimeModes: undefined,
                    }
                  : yield* resolveTargetRechecking({
                      parent,
                      target:
                        committedThread === null
                          ? request.target
                          : {
                              ...request.target,
                              providerInstanceId: committedThread.modelSelection.instanceId,
                            },
                      providers,
                      cwd,
                      skipProjectEnablementFilter: isRetryOfAcceptedCreation,
                      skipAgentModeRefusal: isRetryOfAcceptedCreation,
                    });
              const runtimeMode = yield* resolveRuntimeMode(
                parent.thread.runtimeMode,
                request.runtimeMode,
                target,
              );
              const interactionMode = yield* resolveInteractionMode(
                parent.thread.interactionMode,
                request.interactionMode,
              );
              yield* assertTargetEnabledForProject(parent, commandId, target);
              const title = threadTitle({
                parentTitle: parent.thread.title,
                prompt: request.prompt,
                title: request.title,
                index,
              });
              const initialMessage =
                request.prompt === undefined
                  ? undefined
                  : {
                      senderThreadId: scope.thread.threadId,
                      messageId: stableMessageId({
                        scope,
                        requestKey: key,
                        index,
                      }),
                      text: request.prompt,
                      attachments: [],
                    };
              const created = yield* threadManagement
                .dispatch({
                  type: "thread.create",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId,
                  threadId,
                  projectId: parent.thread.projectId,
                  title,
                  ...(request.title?.trim() ? { titleRenamed: true } : {}),
                  modelSelection: target.modelSelection,
                  runtimeMode,
                  interactionMode,
                  branch: parent.thread.branch,
                  worktreePath: parent.thread.worktreePath,
                  ...(parent.thread.toolOverrides === undefined
                    ? {}
                    : { toolOverrides: parent.thread.toolOverrides }),
                  ...(parent.thread.linkOrigin === undefined
                    ? {}
                    : { linkOrigin: parent.thread.linkOrigin }),
                  ...(initialMessage === undefined ? {} : { initialMessage }),
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to create thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              // A receipt can appear after target resolution; use the committed thread's selection.
              const resolvedModelSelection = (yield* threadManagement
                .getThreadRecords(threadId, [])
                .pipe(Effect.mapError(threadManagementFailure))).thread.modelSelection;
              // A replayed creation that carried no prompt has no run yet.
              if (
                initialMessage !== undefined &&
                !created.storedEvents.some(({ event }) => event.type === "run.created")
              ) {
                const currentParent = (yield* loadThreadRecords(scope.thread.threadId, [])).thread;
                const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
                yield* threadManagement
                  .dispatch({
                    ...initialMessage,
                    type: "message.dispatch",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: stableCommandId({
                      scope,
                      requestKey: key,
                      operation: "dispatch-thread",
                      index,
                    }),
                    threadId,
                    modelSelection: resolvedModelSelection,
                    dispatchMode: { type: "start_immediately" },
                  })
                  .pipe(
                    Effect.provideService(DispatchModeLimit, {
                      runtimeMode: currentParent.runtimeMode,
                      interactionMode: currentParent.interactionMode,
                      refused,
                    }),
                    Effect.mapError((error) =>
                      error._tag === "ThreadManagementProviderInstanceDisabledError"
                        ? threadManagementFailure(error)
                        : failure(
                            "orchestration_error",
                            `Unable to start thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                          ),
                    ),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? error
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's.`,
                              ),
                        ),
                      ),
                    ),
                  );
              }
              const projection = yield* loadThreadRecords(threadId, ["runs"]);
              const run = projection.runs.at(-1);
              yield* threadManagement
                .dispatch({
                  type: "thread.created.record",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "record-created-thread",
                    index,
                  }),
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  targetThreadId: threadId,
                  targetRunId: run?.id ?? null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to record thread ${index + 1} in the parent timeline: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              return {
                threadId,
                link: formatThreadLink(
                  { environmentId: scope.environmentId, threadId },
                  projection.thread.title,
                ),
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource: projection.thread.creationSource,
                providerInstanceId: resolvedModelSelection.instanceId,
                model: resolvedModelSelection.model,
              } satisfies OrchestratorMcpCreatedThread;
            }),
          { concurrency: 1 },
        );
        return { threads: created };
      },
    ),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId = input.allProjects
        ? null
        : yield* resolveProjectTarget(
            parent,
            input.projectId,
            "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread.",
          );
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      const projectThreads = yield* threadManagement
        .listProjectThreads({
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents !== false,
        })
        .pipe(Effect.mapError(listFailure));
      const nowMs = yield* Clock.currentTimeMillis;
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const titleContains = input.titleContains?.normalize("NFC").toLocaleLowerCase();
      // A live status needs a source the index's mayBeLive covers, so a live-only filter
      // skips building shells for every thread that cannot match.
      const mayBeLiveIds =
        statuses !== null &&
        [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status))
          ? new Set(
              (yield* threadManagement
                .listActiveShellIndex()
                .pipe(Effect.mapError(listFailure))).flatMap((entry) =>
                entry.mayBeLive ? [entry.id] : [],
              ),
            )
          : null;
      const candidates = projectThreads
        .filter((thread) => mayBeLiveIds === null || mayBeLiveIds.has(thread.id))
        .filter(
          (thread) =>
            input.settled === undefined || threadSettlement(thread).settled === input.settled,
        )
        .filter(
          (thread) =>
            titleContains === undefined ||
            thread.title.normalize("NFC").toLocaleLowerCase().includes(titleContains),
        )
        // Only a snooze that ends later can hold, so the rest skip building a shell.
        .filter(
          (thread) =>
            input.snoozed !== true ||
            (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs),
        );
      // Shells are the costly part, so build them only for the threads the page needs.
      const shellsOf = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed([])
          : threadManagement
              .getShellSnapshot({ location: "active", threadIds: threads.map(({ id }) => id) })
              .pipe(
                Effect.map((snapshot) => {
                  const shellsById = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
                  return threads.flatMap(({ id }) => shellsById.get(id) ?? []);
                }),
                Effect.mapError(listFailure),
              );
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      let page: ReadonlyArray<OrchestrationV2ThreadShell>;
      let total: number;
      if (statuses === null && input.snoozed === undefined) {
        total = candidates.length;
        page = yield* shellsOf(candidates.slice(cursor, cursor + limit));
      } else {
        // Status and snooze state are derived from the shell.
        const filtered = (yield* shellsOf(candidates))
          .filter((thread) => statuses === null || statuses.has(threadStatus(thread)))
          .filter(
            (thread) => input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed,
          );
        total = filtered.length;
        page = filtered.slice(cursor, cursor + limit);
      }
      const nextCursor = cursor + limit < total ? cursor + limit : null;
      return {
        projectId,
        currentThreadId: parent?.thread.id ?? null,
        threads: page.map((shell) => listItemFromShell(scope, shell, nowMs)),
        nextCursor,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
      const { parent, target, shell, runCount } = yield* loadReadableThread(
        scope,
        input.threadId,
        runLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const operatorRequestThreadId =
        scope.client?.localOperator === true
          ? undefined
          : (scope.thread?.threadId ??
            (scope.client?.linked === true && shell.linkOrigin?.sessionId === scope.client.sessionId
              ? shell.id
              : null));
      const timeline = yield* threadManagement
        .getTimelinePage(shell.id, {
          ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
          ...(newestFirst
            ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
            : {}),
          limit,
          view,
          ...(operatorRequestThreadId === undefined ? {} : { operatorRequestThreadId }),
          ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadManagementFailure),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        yield* Clock.currentTimeMillis,
        input.afterPosition === undefined &&
          input.itemId === undefined &&
          (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems),
      );
      const recentRuns = target.runs
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .slice(0, runLimit)
        .map((run) => threadRun(target, run));
      const { items, start } = timelineItemsWithinBudget(
        {
          thread,
          recentRuns,
          nextPosition: null,
          hasMore: false,
          earlierPosition: null,
          note: THREAD_READ_TRUNCATED_NOTE,
        },
        timeline.items.map((row) => ({
          row: { ...row, item: projectOperatorTurnItemForWire(row.item) },
          maxChars,
          messagesByThreadId,
          ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
        })),
        newestFirst,
      );
      const page = timeline.items.slice(start, start + items.length);
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === target.thread.id).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      if (parent !== undefined && scope.thread !== undefined && tasks.length > 0 && !readPastEnd) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
          const resultRunIds = resultRunId === undefined ? [] : [resultRunId];
          const resultRecords = yield* threadManagement
            .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            pageIncludesTerminalTaskResult({
              parentThreadId: parent.thread.id,
              items,
              task,
              target: { ...target, ...resultRecords },
            })
          ) {
            yield* readTask(
              scope as McpThreadInvocationScope,
              task.id,
              false,
              true,
              "thread-read-acknowledge",
            );
          }
        }
      }
      return {
        thread,
        recentRuns,
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
        ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
      } satisfies OrchestratorMcpThreadReadResult;
    }),
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);

      const admission = scope.paperclipAdmission;
      const policy = target.thread.paperclipPolicy;
      if (policy?.taskSnapshot !== undefined) {
        return yield* failure(
          "capability_denied",
          "This Paperclip implementation cannot continue.",
        );
      }
      if (admission !== undefined || policy !== undefined) {
        const denied = failure(
          "capability_denied",
          "Sending to a Paperclip thread requires its signed continuation admission.",
        );
        if (
          admission?.action !== "send" ||
          scope.thread !== undefined ||
          scope.client === undefined ||
          scope.client.linked === true ||
          policy === undefined ||
          policy.rootThreadId !== target.thread.id ||
          admission.threadId !== target.thread.id ||
          target.thread.worktreePath !== null ||
          admission.projectId !== policy.projectId ||
          admission.projectUpdatedAt !== policy.projectUpdatedAt ||
          admission.workspaceRoot !== policy.workspaceRoot
        ) {
          return yield* denied;
        }
        const driverKind = yield* ProviderAdapterRegistry.resolveDriverKind(
          providerAdapters,
          policy.primary.instanceId,
        );
        if (
          (policy.canDelegate === true) !== (admission.canDelegate === true) ||
          !Paperclip.matchesPrimary(admission, policy.primary, { driverKind }) ||
          !Paperclip.allowedThreadSelection(target.thread, target.thread.modelSelection, {
            driverKind,
          }) ||
          !(yield* Paperclip.matchesCheckout(
            admission,
            yield* requireProject(target.thread.projectId),
          ))
        ) {
          return yield* denied;
        }
      }
      const mode = input.mode ?? "auto";
      const key = yield* requestKey(admission?.requestId ?? input.clientRequestId);
      const { messageId, commandId } =
        admission === undefined
          ? {
              messageId: stableOperationMessageId({
                scope,
                requestKey: key,
                operation: "thread-send",
              }),
              commandId: stableCommandId({ scope, requestKey: key, operation: "thread-send" }),
            }
          : Paperclip.admissionSendIds(input.threadId, key);
      const result = yield* threadManagement
        .sendToThread({
          projectId: target.thread.projectId,
          commandId,
          threadId: input.threadId,
          ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
          // A linked environment's agent has no thread here; the link names it.
          ...(parent === undefined && scope.client?.senderThread !== undefined
            ? { linkedSender: scope.client.senderThread }
            : {}),
          messageId,
          text: input.message,
          attachments: [],
          mode,
          ...(input.freshContext ? { freshContext: true } : {}),
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.provideService(
            Paperclip.AuthorizedMessageThread,
            admission === undefined ? undefined : input.threadId,
          ),
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      return {
        threadId: input.threadId,
        link: threadLinkFor(scope, input.threadId, target.thread.title),
        messageId,
        runId: result.run.id,
        ...(result.originalRunId === undefined ? {} : { originalRunId: result.originalRunId }),
        ...(result.originalRunIdPruned === true ? { originalRunIdPruned: true as const } : {}),
        ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
        status: result.run.status,
        delivery: result.delivery,
      } satisfies OrchestratorMcpThreadSendResult;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      const result = yield* threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          timeoutMs: Math.min(
            MAX_WAIT_TIMEOUT_MS,
            Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
          ),
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(input.untilScopedStopSettled === true ? { untilScopedStopSettled: true } : {}),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const status = result.run === null ? "idle" : runOutcome(result.run);
      const exactRunTimedOut = result.timedOut && input.runId !== undefined;
      const needsInput =
        exactRunTimedOut &&
        result.run !== null &&
        (yield* runWaitNeedsInput(
          target.thread.projectId,
          result.run,
          input.untilDelegatedWorkSettled === true,
        ));
      // A task's first run carries no task id; the child's untagged runs continue that task
      // until it has a result.
      const taskId =
        result.run?.delegatedTaskId ??
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
      const ownedTask =
        result.timedOut &&
        !needsInput &&
        status !== "waiting" &&
        parent !== undefined &&
        taskId !== undefined &&
        (yield* loadTasks(parent.thread.id, [taskId])).some(
          (task) =>
            task.id === taskId &&
            task.origin === "app_owned" &&
            task.threadId === parent.thread.id &&
            task.childThreadId === input.threadId &&
            task.completionDelivery?.state !== "disposed" &&
            (result.run?.delegatedTaskId !== undefined || task.result === null),
        );
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"])
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      const wakesCaller =
        ownedTask &&
        !childRequests.some(
          (request) => request.status === "pending" && request.responseCapability.type === "live",
        );
      return {
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status,
        timedOut: result.timedOut,
        ...(exactRunTimedOut ? { needsInput } : {}),
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: { runId: result.resultRun.id, status: runOutcome(result.resultRun) },
            }),
        ...(result.scopedStopSettled === true ? { scopedStopSettled: true } : {}),
        ...(result.run?.output === undefined ? {} : { output: result.run.output.value }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);
      const key = yield* requestKey(input.clientRequestId);
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const refusalFailure = (refusal: DispatchModeRefusal) =>
        failure(
          refusal.mode === "runtime"
            ? "runtime_mode_escalation_denied"
            : "interaction_mode_escalation_denied",
          `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's.`,
        );
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const stopped = yield* Effect.gen(function* () {
          const stopped = yield* threadManagement.dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            // Descendants are stopped below, under the same mode limit, not by the orchestrator.
            stopDelegatedTasks: false,
            reason,
          });
          // A retry with the same clientRequestId repeats only the stops that failed.
          yield* threadManagement.stopDelegatedTasks({
            threadId: input.threadId,
            commandId,
            reason,
          });
          return stopped;
        }).pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              refusal === undefined ? stopFailed(error) : Effect.fail(refusalFailure(refusal)),
            ),
          ),
        );
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-interrupt" });
      const reason = agentStopReason(input.reason);
      const result = yield* threadManagement
        .interruptThread({
          projectId: target.thread.projectId,
          commandId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId, followRestart: true }),
          reason,
        })
        .pipe(
          Effect.tap((result) =>
            Effect.gen(function* () {
              if (input.runId === undefined) return;
              yield* threadManagement.stopDelegatedTasks({
                threadId: input.threadId,
                runId: input.runId,
                commandId,
                reason,
              });
              if (result.type !== "no_active_run" && result.run.id !== input.runId) {
                yield* threadManagement.stopDelegatedTasks({
                  threadId: input.threadId,
                  runId: result.run.id,
                  commandId: CommandId.make(`${commandId}:continuation:${result.run.id}`),
                  reason,
                });
              }
            }),
          ),
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail(
                refusal !== undefined
                  ? refusalFailure(refusal)
                  : isThreadManagementError(error)
                    ? threadManagementFailure(error)
                    : failure(
                        "orchestration_error",
                        `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                      ),
              ),
            ),
          ),
        );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
        ...(result.type === "interrupt_requested" &&
        result.run.status === "queued" &&
        result.dispatch.storedEvents.some(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === result.run.id &&
            event.payload.status === "cancelled",
        )
          ? { queuedCancelled: true, scopedStopSettled: true }
          : {}),
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
> = Layer.effect(OrchestratorMcpService, make);
