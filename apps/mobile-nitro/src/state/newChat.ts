import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  type ConsumedComposerDraft,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  ProjectId,
  type RuntimeMode,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { buildModelOptions } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import type { DraftAttachment } from "./composerAttachments.ts";
import {
  hasNewerSyncedComposerDraftRevision,
  onRemoteComposerDraftApplied,
  readComposerDraft,
  runWithNitroComposerDraftSyncSuppressed,
} from "./composerDrafts.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { takeReviewComments } from "./reviewComments.ts";
import { enqueueNewChat } from "./threadOutbox.ts";
import { composerSettingsAtom, environmentProjects } from "./threads.ts";

/**
 * The new-thread draft, like apps/mobile's new-task flow: where it runs and on which branch. The
 * model and permissions sit in the composer settings of `threadId`, the id the thread is created
 * with, so the composer's model picker edits them as it does for a thread.
 */
export type NewChatDraft = {
  readonly draftId?: string;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  /** null follows the project's default (`defaultThreadEnvMode`). */
  readonly workspaceMode: "local" | "worktree" | null;
  /** The new worktree's base branch; null takes the checkout's current branch. */
  readonly baseBranch: string | null;
  /** Existing worktree path (for drafts synced from web targeting an existing worktree). */
  readonly worktreePath?: string | null;
  /** null follows the project's `newWorktreesStartFromOrigin`. */
  readonly startFromOrigin: boolean | null;
  /** Tracked repositories the new worktree takes, by path; null leaves the choice to the server. */
  readonly repositories: ReadonlyArray<string> | null;
  /** A pull request the thread starts from, in its own worktree at the PR's head. */
  readonly pullRequestReference?: string;
};
const freshDraft = (previous?: NewChatDraft): NewChatDraft => {
  const id = randomUUID();
  return {
    draftId: id,
    threadId: ThreadId.make(id),
    environmentId: previous?.environmentId ?? null,
    projectId: previous?.projectId ?? null,
    workspaceMode: null,
    baseBranch: null,
    worktreePath: null,
    startFromOrigin: null,
    repositories: null,
  };
};

type NewChatExecutedListener = (input: {
  readonly draftId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly expectedMaxUpdatedAtMs?: number;
}) => boolean | void;
const newChatExecutedListeners = new Set<NewChatExecutedListener>();

export function onNewChatExecuted(listener: NewChatExecutedListener): () => void {
  newChatExecutedListeners.add(listener);
  return () => {
    newChatExecutedListeners.delete(listener);
  };
}
/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  if (appAtomRegistry.get(newChatDraftAtom) === null) beginNewChat();
  updateNewChat({
    environmentId,
    projectId,
    baseBranch: null,
    worktreePath: null,
    repositories: null,
  });
}
export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  const preferences = readPreferences();
  if (!preferences.useLastProjectForNewThreads) {
    appAtomRegistry.set(newChatDraftAtom, freshDraft());
    return;
  }
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const seed =
    remembered !== null
      ? {
          environmentId: EnvironmentId.make(remembered.environmentId),
          projectId: ProjectId.make(remembered.projectId),
        }
      : previous !== null
        ? { environmentId: previous.environmentId, projectId: previous.projectId }
        : undefined;
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    ...(seed === undefined ? {} : seed),
  });
}

/** Opens a draft on the pull request's project, to run in the PR's worktree. */
export function beginNewChatFromPullRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequestReference: string;
}): NewChatDraft {
  const draft: NewChatDraft = {
    ...freshDraft(),
    environmentId: input.environmentId,
    projectId: input.projectId,
    workspaceMode: "worktree",
    pullRequestReference: input.pullRequestReference,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  return draft;
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  const projectOrWorkspaceChanged =
    (patch.environmentId !== undefined && patch.environmentId !== current.environmentId) ||
    (patch.projectId !== undefined && patch.projectId !== current.projectId) ||
    patch.workspaceMode !== undefined ||
    patch.baseBranch !== undefined ||
    patch.startFromOrigin !== undefined ||
    patch.repositories !== undefined ||
    patch.pullRequestReference !== undefined;
  const nextWorktreePath =
    patch.worktreePath !== undefined
      ? patch.worktreePath
      : projectOrWorkspaceChanged
        ? null
        : (current.worktreePath ?? null);
  appAtomRegistry.set(newChatDraftAtom, {
    ...current,
    ...patch,
    worktreePath: nextWorktreePath,
  });
}

export function projectSettingsOf(config: ServerConfig | null, project: EnvironmentProject | null) {
  return resolveProjectSettings(
    config?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
  ).settings;
}

/**
 * The model a new thread starts on when the composer has no pick, as apps/mobile resolves it:
 * the project's default, else the provider default, swapped for the fallback while its limit is
 * spent. The t3.json project file's overrides are not read.
 */
export function defaultNewThreadModel(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): ModelSelection | null {
  const settings = projectSettingsOf(config, project);
  const options = buildModelOptions(config, null, project?.id ?? null);
  const projectDefault = settings.defaultModelSelection ?? null;
  const usableDefault =
    projectDefault !== null &&
    options.some(
      (option) =>
        option.selection.instanceId === projectDefault.instanceId &&
        option.selection.model === projectDefault.model,
    )
      ? projectDefault
      : null;
  const defaultSelection =
    usableDefault ??
    options.find((option) => option.isDefault)?.selection ??
    options[0]?.selection ??
    null;
  return resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    now: Date.now(),
    ...(config ? { settings: config.settings } : {}),
    projectId: project?.id ?? null,
  }).selection;
}

export function defaultNewThreadRuntimeMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): RuntimeMode {
  return projectSettingsOf(config, project).defaultRuntimeMode;
}

export function defaultWorkspaceMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): "local" | "worktree" {
  return projectSettingsOf(config, project).defaultThreadEnvMode === "worktree"
    ? "worktree"
    : "local";
}

/**
 * Saves the thread with its first message to the outbox, which creates it as apps/mobile's outbox
 * delivers a new task. Resolves why it could not be saved or the server refused it, else whether
 * it waits for its environment (`queued`) rather than being on the server already.
 */
export async function startNewChat(input: {
  readonly draft: NewChatDraft;
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  /** The records the text's mention chips name. */
  readonly mentions?: OrchestrationMessageContext | undefined;
  readonly currentBranch: string | null;
  /** null while the project's refs are unread, as when its environment is offline. */
  readonly isGitRepo: boolean | null;
  /** A non-Git project folder whose tracked Git repositories can still get a worktree. */
  readonly tracksGitRepositories: boolean;
  readonly consumedDraft?: ConsumedComposerDraft;
}): Promise<{ readonly failure: string } | { readonly failure: null; readonly queued: boolean }> {
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) {
    return { failure: mNow(msg("Choose a project first.")) };
  }
  const environmentId = draft.environmentId;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return { failure: mNow(msg("This project is not loaded yet.")) };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const modelSelection = settings.modelSelection ?? defaultNewThreadModel(config, project);
  if (modelSelection === null) {
    return { failure: mNow(msg("No model is available on this environment.")) };
  }
  const runtimeMode =
    settings.runtimeMode !== undefined &&
    managedRuntimeModeDenial(config?.managedPolicy, settings.runtimeMode) === undefined
      ? settings.runtimeMode
      : defaultNewThreadRuntimeMode(config, project);
  const existingWorktreePath = draft.worktreePath ?? null;
  const canWorktree = input.isGitRepo !== false || input.tracksGitRepositories;
  const workspaceMode =
    existingWorktreePath !== null
      ? "local"
      : canWorktree
        ? (draft.workspaceMode ?? defaultWorkspaceMode(config, project))
        : "local";
  const branch =
    existingWorktreePath !== null || workspaceMode === "worktree"
      ? (draft.baseBranch ?? input.currentBranch)
      : input.currentBranch;
  const startFromOrigin =
    existingWorktreePath === null &&
    input.isGitRepo !== false &&
    (draft.startFromOrigin ?? projectSettingsOf(config, project).newWorktreesStartFromOrigin);
  // Context chips added to the draft, such as the pull request it starts from.
  const chips = runWithNitroComposerDraftSyncSuppressed(() =>
    takeReviewComments({ environmentId, threadId: draft.threadId }, text),
  );
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = deriveThreadTitleSeed(
    {
      text,
      attachments: input.attachments.map((attachment) => ({
        type:
          attachment.normalizedUpload?.environmentId === environmentId ||
          attachment.kind === "image"
            ? "image"
            : "file",
        name:
          attachment.normalizedUpload?.environmentId === environmentId
            ? attachment.normalizedUpload.descriptor.name
            : attachment.name,
      })),
    },
    mNow,
  );
  const draftKey = scopedThreadKey(scopeThreadRef(environmentId, draft.threadId));
  let remoteDraftAppliedDuringSend = false;
  const unsubscribeRemoteDuringSend = onRemoteComposerDraftApplied((appliedKey) => {
    if (appliedKey === draftKey) {
      remoteDraftAppliedDuringSend = true;
    }
  });
  let queued = false;
  try {
    const outcome = await enqueueNewChat({
      environmentId,
      threadId: draft.threadId,
      messageId: MessageId.make(randomUUID()),
      commandId: CommandId.make(randomUUID()),
      text: chips.text,
      ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
      ...(draft.pullRequestReference ? { pullRequestReference: draft.pullRequestReference } : {}),
      attachments: input.attachments,
      title,
      modelSelection,
      runtimeMode,
      interactionMode: settings.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
      projectId: project.id,
      projectTitle: project.title,
      projectCwd: project.workspaceRoot,
      workspaceMode,
      branch,
      ...(existingWorktreePath !== null ? { worktreePath: existingWorktreePath } : {}),
      startFromOrigin,
      ...(existingWorktreePath === null &&
      workspaceMode === "worktree" &&
      draft.repositories !== null
        ? { repositories: draft.repositories }
        : {}),
      ...(input.consumedDraft !== undefined ? { consumedDraft: input.consumedDraft } : {}),
      createdAt: new Date().toISOString(),
    });
    if (outcome._tag === "Failed") {
      if (
        !hasNewerSyncedComposerDraftRevision({
          key: draftKey,
          ...(input.consumedDraft !== undefined
            ? { submittedSyncUpdatedAtMs: input.consumedDraft.maxUpdatedAtMs }
            : {}),
          remoteDraftApplied: remoteDraftAppliedDuringSend,
        })
      ) {
        chips.restore();
      }
      return { failure: outcome.message };
    }
    queued = outcome._tag === "Queued";
  } finally {
    unsubscribeRemoteDuringSend();
  }
  armLiveActivityForLocalWork({
    environmentId,
    threadTitle: title,
    projectTitle: project.title,
  });
  if (!isScratchProject(project, config?.scratchWorkspaceRoot)) {
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId !== environmentId || last?.projectId !== project.id) {
      void savePreferences({ lastThreadProject: { environmentId, projectId: project.id } });
    }
  }
  const executedDraftId = draft.draftId ?? draft.threadId;
  const expectedMaxUpdatedAtMs = input.consumedDraft?.maxUpdatedAtMs;
  const localDraft = readComposerDraft(
    scopedThreadKey(scopeThreadRef(environmentId, draft.threadId)),
  );
  let preservedNewerDraft =
    expectedMaxUpdatedAtMs !== undefined &&
    (localDraft.syncUpdatedAtMs ?? 0) > expectedMaxUpdatedAtMs;
  for (const listener of newChatExecutedListeners) {
    if (
      listener({
        draftId: executedDraftId,
        environmentId,
        threadId: draft.threadId,
        ...(expectedMaxUpdatedAtMs !== undefined ? { expectedMaxUpdatedAtMs } : {}),
      }) === false
    ) {
      preservedNewerDraft = true;
    }
  }
  const currentActiveDraft = appAtomRegistry.get(newChatDraftAtom);
  const stillSameActiveDraft =
    currentActiveDraft !== null &&
    (currentActiveDraft.draftId ?? currentActiveDraft.threadId) === executedDraftId;
  if (!preservedNewerDraft && stillSameActiveDraft) {
    runWithNitroComposerDraftSyncSuppressed(() => {
      appAtomRegistry.set(
        newChatDraftAtom,
        readPreferences().useLastProjectForNewThreads ? freshDraft(draft) : freshDraft(),
      );
    });
  }
  return { failure: null, queued };
}
