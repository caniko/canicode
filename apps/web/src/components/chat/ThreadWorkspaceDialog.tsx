import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  buildThreadWorkspaceMoveCatalog,
  isThreadEligibleForWorkspaceMove,
  isThreadIdleForWorkspaceMove,
  threadNeedsWorkspaceMove,
  type ThreadWorkspaceMoveProjectOption,
  type ThreadWorkspaceMoveSelection,
} from "@t3tools/client-runtime/thread-workspace-move";
import type { ProjectId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { CheckIcon, FolderXIcon, SearchIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentPresentation } from "../../state/presentation";
import {
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  readFailedThreadWorkspaceMove,
  threadWorkspaceDialogAtom,
  type ThreadWorkspaceDialogRequest,
} from "../../state/threadWorkspace";
import { environmentThreadShells } from "../../state/threads";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { Badge } from "../ui/badge";
import {
  revealWorkspaceMoveFolder,
  showWorkspaceMoveSuccess,
  useMoveThreadWorkspaces,
  type WorkspaceMoveFailure,
  workspaceMoveBlockedReason,
} from "../threadWorkspaceMove";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function MissingWorkspaceWarning({
  thread,
  path,
  changeProject,
  canMove,
  checking,
  onCheck,
}: {
  readonly thread: ScopedThreadRef;
  readonly path: string;
  readonly changeProject: boolean;
  readonly canMove: boolean;
  readonly checking: boolean;
  readonly onCheck: () => void;
}) {
  const gt = useGT();
  return (
    <div className="chat-content-lane py-3">
      <Alert variant="warning" size="compact" controlAlignment="first-line">
        <FolderXIcon />
        <AlertTitle>
          <T>Workspace folder missing</T>
        </AlertTitle>
        <AlertDescription>
          <code className="break-all">{path}</code>
          <div className="flex flex-wrap gap-1.5">
            {canMove ? (
              <>
                <Button
                  size="xs"
                  onClick={() =>
                    openThreadWorkspaceDialog(
                      thread,
                      changeProject ? "project-directory" : "directory",
                    )
                  }
                >
                  {changeProject ? <T>Change project folder</T> : <T>Choose folder</T>}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => openThreadWorkspaceDialog(thread, "scratch")}
                >
                  <T>Continue without project</T>
                </Button>
              </>
            ) : null}
            <Button size="xs" variant="ghost" disabled={checking} onClick={onCheck}>
              {checking ? gt`Checking…` : gt`Check again`}
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}

const requestedThreadShellsAtom = Atom.family((request: ThreadWorkspaceDialogRequest) =>
  Atom.make((get) =>
    request.threads.flatMap((ref) => {
      const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
      return shell ? [shell] : [];
    }),
  ),
);

function useThreadWorkspaceOverlayRetention(
  request: ThreadWorkspaceDialogRequest,
  hasThreads: boolean,
) {
  const environmentId = request.threads[0].environmentId;
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const { isReady, presentation } = useEnvironmentPresentation(environmentId);
  const retained =
    request.kind === "single" ||
    ((!isReady || presentation !== null) && (!connected || hasThreads));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the global overlay request when its backing environment or threads disappear
  useEffect(() => {
    if (!retained) closeThreadWorkspaceDialog(request);
  }, [request, retained]);
  return retained;
}

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  return request === null ? null : <ThreadWorkspaceDialog key={request.id} request={request} />;
}

function WorkspaceOption({
  id,
  selected,
  disabled,
  icon,
  title,
  detail,
  badge,
  onSelect,
  onSubmit,
}: {
  readonly id: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly detail: string;
  readonly badge: ReactNode;
  readonly onSelect: () => void;
  readonly onSubmit: () => void;
}) {
  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={selected}
      disabled={disabled}
      tabIndex={-1}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      onDoubleClick={onSubmit}
      className={cn(
        "flex w-full items-center gap-3 rounded-md px-3 py-2 text-start hover:bg-accent disabled:opacity-60",
        selected && "bg-accent ring-1 ring-inset ring-ring/40",
      )}
    >
      <span className="shrink-0" aria-hidden>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{title}</span>
          {badge}
        </span>
        <WorkspacePath path={detail} />
      </span>
      <span className="size-4 shrink-0" aria-hidden>
        {selected ? <CheckIcon className="size-4 text-primary" /> : null}
      </span>
    </button>
  );
}

function WorkspacePath({ path }: { readonly path: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="block truncate font-mono text-xs text-muted-foreground" />}
      >
        {path}
      </TooltipTrigger>
      <TooltipPopup variant="path">{path}</TooltipPopup>
    </Tooltip>
  );
}

function WorkspaceOptionBadge({
  retry,
  option,
  bulk,
}: {
  readonly retry: boolean;
  readonly option?: ThreadWorkspaceMoveProjectOption;
  readonly bulk: boolean;
}) {
  const gt = useGT();
  if (retry) {
    return (
      <Badge size="sm" variant="warning">
        <T>Retry</T>
      </Badge>
    );
  }
  if (option?.isReturnToRoot) {
    return (
      <Badge size="sm" variant="secondary">
        <T>Project root</T>
      </Badge>
    );
  }
  if (bulk && option && option.alreadyRootedCount > 0) {
    return (
      <Badge
        size="sm"
        variant="outline"
      >{gt`${{ count: option.alreadyRootedCount }} already here`}</Badge>
    );
  }
  return null;
}

interface WorkspaceMoveAttempt {
  readonly target: ThreadWorkspaceMoveSelection;
  readonly movedThreadKeys: readonly string[];
  readonly total: number;
  readonly failures: readonly WorkspaceMoveFailure[];
  readonly rpcFailedThreadIds: ReadonlySet<ThreadId>;
  readonly narrowsThreads: boolean;
}

function isAllowedDialogTarget(
  request: ThreadWorkspaceDialogRequest,
  target: ThreadWorkspaceMoveSelection,
): boolean {
  if (request.mode === "scratch") return target === "scratch";
  if (!request.candidateProjectIds) return true;
  return target !== "scratch" && request.candidateProjectIds.includes(target);
}

function readRetainedAttempt(
  request: ThreadWorkspaceDialogRequest,
  projectsById: ReadonlyMap<ProjectId, Pick<EnvironmentProject, "isScratch">>,
): WorkspaceMoveAttempt | null {
  const shells = appAtomRegistry.get(requestedThreadShellsAtom(request));
  const shellById = new Map(shells.map((shell) => [shell.id, shell]));
  let target: ThreadWorkspaceMoveSelection | undefined;
  const failures: WorkspaceMoveFailure[] = [];
  const rpcFailedThreadIds = new Set<ThreadId>();
  for (const ref of request.threads) {
    const failure = readFailedThreadWorkspaceMove(ref);
    if (!failure || !isAllowedDialogTarget(request, failure.target)) continue;
    if (target !== undefined && target !== failure.target) return null;
    target = failure.target;
    failures.push({
      threadId: ref.threadId,
      title: shellById.get(ref.threadId)?.title ?? ref.threadId,
      reason: failure.error,
    });
    rpcFailedThreadIds.add(ref.threadId);
  }
  if (target === undefined) return null;
  const destination =
    target === "scratch"
      ? ({ type: "scratch" } as const)
      : ({ type: "project", projectId: target } as const);
  for (const ref of request.threads) {
    if (rpcFailedThreadIds.has(ref.threadId)) continue;
    const shell = shellById.get(ref.threadId);
    if (!shell || threadNeedsWorkspaceMove(shell, destination, projectsById)) {
      return null;
    }
  }
  return {
    target,
    movedThreadKeys: [],
    total: failures.length,
    failures,
    rpcFailedThreadIds,
    narrowsThreads: false,
  };
}

function ThreadWorkspaceDialog({ request }: { readonly request: ThreadWorkspaceDialogRequest }) {
  const { mode, candidateProjectIds } = request;
  const environmentId = request.threads[0].environmentId;
  const bulk = request.threads.length > 1;
  const gt = useGT();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const shells = useAtomValue(requestedThreadShellsAtom(request));
  const retained = useThreadWorkspaceOverlayRetention(request, shells.length > 0);
  const projects = useProjects();
  const groups = useSidebarProjectGroups();
  const move = useMoveThreadWorkspaces();
  const projectsById = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(() => readRetainedAttempt(request, projectsById));
  const [picked, setPicked] = useState<ThreadWorkspaceMoveSelection | null>(
    () => attempt?.target ?? (mode === "scratch" ? "scratch" : null),
  );
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const close = () => closeThreadWorkspaceDialog(request);
  const pending = progress !== null;
  const retryTarget = attempt?.target ?? null;
  const failedThreadIds = attempt?.narrowsThreads
    ? new Set(attempt.failures.map((failure) => failure.threadId))
    : null;
  const remainingThreads = shells.filter(
    (thread) => !failedThreadIds || failedThreadIds.has(thread.id),
  );
  const count = attempt?.narrowsThreads ? attempt.failures.length : remainingThreads.length;
  const partial = bulk && attempt?.narrowsThreads === true && count < request.threads.length;
  const catalog = buildThreadWorkspaceMoveCatalog({
    environmentId,
    threads: remainingThreads,
    projects: candidateProjectIds
      ? [...projectsById.values()].filter(
          (project) => project.isScratch || candidateProjectIds.includes(project.id),
        )
      : [...projectsById.values()],
    query,
    retryTarget,
    scratchSearchTerms: [gt`No project`],
  });
  const showScratch = catalog.showScratch && !candidateProjectIds;
  const choices: ThreadWorkspaceMoveSelection[] = catalog.projects.map(({ project }) => project.id);
  if (showScratch) choices.push("scratch");
  const selection = picked;
  const selectionVisible =
    selection === "scratch"
      ? showScratch
      : catalog.projects.some(({ project }) => project.id === selection);
  const canSubmit =
    !pending && selection !== null && (mode !== "project" || selectionVisible) && count > 0;
  const retrying = retryTarget !== null && selection === retryTarget;
  const shell = remainingThreads[0];
  const current = shell ? projectsById.get(shell.projectId) : undefined;
  const source = shell?.worktreePath ?? current?.workspaceRoot;
  const listId = `${id}-destinations`;
  const optionId = (value: ThreadWorkspaceMoveSelection) => `${listId}-${value}`;
  const displayTitles = (attempt?.narrowsThreads ? attempt.failures : remainingThreads)
    .slice(0, 3)
    .map((thread) => thread.title)
    .join(", ");
  const remaining = count - 3;
  const clearSearch = () => {
    setQuery("");
    inputRef.current?.focus();
  };

  const submit = async (choice: ThreadWorkspaceMoveSelection | null) => {
    if (choice === null || pending || (mode === "project" && !choices.includes(choice))) return;
    const target =
      choice === "scratch"
        ? ({ type: "scratch" } as const)
        : ({ type: "project", projectId: choice } as const);
    const isRetry = attempt?.target === choice;
    const submitThreadIds =
      isRetry && attempt
        ? new Set(attempt.failures.map((failure) => failure.threadId))
        : failedThreadIds;
    const skippedFailures = new Map(
      attempt?.narrowsThreads ? attempt.failures.map((failure) => [failure.threadId, failure]) : [],
    );
    const nextRpcFailedThreadIds = new Set<ThreadId>();
    const eligibleNow = [];
    for (const thread of appAtomRegistry.get(requestedThreadShellsAtom(request))) {
      if (submitThreadIds && !submitThreadIds.has(thread.id)) continue;
      const retainedFailure = readFailedThreadWorkspaceMove(
        scopeThreadRef(environmentId, thread.id),
      );
      const rpcFailed =
        (isRetry && attempt.rpcFailedThreadIds.has(thread.id)) ||
        (isAllowedDialogTarget(request, choice) && retainedFailure?.target === choice);
      const needsMove = threadNeedsWorkspaceMove(thread, target, projectsById, {
        forceRetry: rpcFailed || mode === "scratch",
      });
      if (!needsMove) {
        skippedFailures.delete(thread.id);
        continue;
      }
      if (!isThreadEligibleForWorkspaceMove(thread) || !isThreadIdleForWorkspaceMove(thread)) {
        if (rpcFailed) nextRpcFailedThreadIds.add(thread.id);
        if (!skippedFailures.has(thread.id)) {
          skippedFailures.set(thread.id, {
            threadId: thread.id,
            title: thread.title,
            reason:
              rpcFailed && retainedFailure ? retainedFailure.error : workspaceMoveBlockedReason(),
          });
        }
        continue;
      }
      skippedFailures.delete(thread.id);
      eligibleNow.push(thread);
    }
    const total = eligibleNow.length;
    if (!isRetry && total === 0 && skippedFailures.size === 0) return;
    if (total > 0) setProgress({ done: 0, total });
    const { failures: moveFailures, movedThreadKeys } =
      total > 0
        ? await move(environmentId, eligibleNow, target, (done) => setProgress({ done, total }))
        : { failures: [], movedThreadKeys: [] };
    if (total > 0) setProgress(null);
    for (const { threadId } of moveFailures) nextRpcFailedThreadIds.add(threadId);
    const nextFailures = [...moveFailures, ...skippedFailures.values()];
    if (request.kind === "bulk" && movedThreadKeys.length > 0) {
      useThreadSelectionStore.getState().removeFromSelection(movedThreadKeys);
    }
    const movedKeys = isRetry ? [...attempt.movedThreadKeys, ...movedThreadKeys] : movedThreadKeys;
    const project = target.type === "project" ? projectsById.get(target.projectId) : undefined;
    const group = project
      ? groups.find((candidate) =>
          candidate.memberProjectRefs.some(
            (ref) => ref.environmentId === environmentId && ref.projectId === project.id,
          ),
        )
      : undefined;
    if (nextFailures.length > 0) {
      if (group && movedThreadKeys.length > 0) revealWorkspaceMoveFolder(group);
      setPicked(choice);
      setQuery("");
      setAttempt({
        target: choice,
        movedThreadKeys: movedKeys,
        total: movedKeys.length + nextFailures.length,
        failures: nextFailures,
        rpcFailedThreadIds: nextRpcFailedThreadIds,
        narrowsThreads: true,
      });
      return;
    }
    if (movedKeys.length > 0) showWorkspaceMoveSuccess(movedKeys, project?.title ?? null, group);
    close();
  };

  if (!retained) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogPopup
        {...(mode === "project" && { initialFocus: inputRef })}
        showCloseButton={!pending}
      >
        <DialogHeader>
          <DialogTitle>
            {mode === "scratch" ? (
              <T>Continue without project</T>
            ) : partial ? (
              count === 1 ? (
                gt`Move remaining thread to project`
              ) : (
                gt`Move ${{ count }} remaining threads to project`
              )
            ) : count > 1 ? (
              gt`Move ${{ count }} threads to project`
            ) : (
              <T>Move thread to project</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {mode === "scratch" ? (
              <T>This thread will continue in an empty folder. Its conversation stays here.</T>
            ) : count > 1 ? (
              <T>Conversations stay with their threads. Files stay in their current folders.</T>
            ) : (
              <T>The conversation stays with the thread. Files stay in their current folder.</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={id}
            onSubmit={(event) => {
              event.preventDefault();
              void submit(selection);
            }}
            className="space-y-3"
          >
            {mode === "project" ? (
              <>
                <div className="rounded-md bg-muted/50 px-3 py-2">
                  {bulk ? (
                    <>
                      <div className="text-sm font-medium">
                        {partial
                          ? count === 1
                            ? gt`1 thread remaining`
                            : gt`${{ count }} threads remaining`
                          : gt`${{ count }} threads selected`}
                      </div>
                      <div className="line-clamp-2 break-words text-xs text-muted-foreground">
                        {remaining > 0
                          ? gt`${{ displayTitles }} +${{ remaining }} more`
                          : displayTitles}
                      </div>
                      {remainingThreads.some(
                        (thread) =>
                          thread.worktreePath !== null &&
                          !projectsById.get(thread.projectId)?.isScratch,
                      ) ? (
                        <div className="mt-1 text-xs text-muted-foreground">
                          <T>Worktree threads will move to the destination project root.</T>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div className="flex items-center gap-3">
                      {current && !current.isScratch ? (
                        <ProjectFavicon project={current} className="size-4 shrink-0" />
                      ) : (
                        <FolderXIcon
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium">
                            {current && !current.isScratch ? current.title : gt`No project`}
                          </span>
                          {shell && shell.worktreePath !== null && !current?.isScratch ? (
                            <Badge size="sm" variant="secondary">
                              {shell.branch ?? gt`Worktree`}
                            </Badge>
                          ) : null}
                        </div>
                        {source ? <WorkspacePath path={source} /> : null}
                      </div>
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <Input
                      ref={inputRef}
                      role="combobox"
                      aria-label={gt`Search projects`}
                      placeholder={gt`Search by project name or folder…`}
                      aria-autocomplete="list"
                      aria-controls={listId}
                      aria-expanded={true}
                      aria-activedescendant={
                        selection !== null && selectionVisible ? optionId(selection) : undefined
                      }
                      autoComplete="off"
                      value={query}
                      readOnly={pending}
                      onValueChange={setQuery}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter" && !canSubmit) event.preventDefault();
                        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                        event.preventDefault();
                        if (pending || choices.length === 0) return;
                        const index = selection === null ? -1 : choices.indexOf(selection);
                        const nextIndex =
                          index === -1
                            ? event.key === "ArrowDown"
                              ? 0
                              : choices.length - 1
                            : Math.max(
                                0,
                                Math.min(
                                  choices.length - 1,
                                  index + (event.key === "ArrowDown" ? 1 : -1),
                                ),
                              );
                        const next = choices[nextIndex];
                        if (next === undefined) return;
                        setPicked(next);
                        event.currentTarget.ownerDocument
                          .getElementById(optionId(next))
                          ?.scrollIntoView({ block: "nearest" });
                      }}
                    />
                  </div>
                  {query.length > 0 ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Clear search`}
                      disabled={pending}
                      onClick={clearSearch}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </div>
                <div
                  id={listId}
                  role="listbox"
                  aria-label={gt`Destination project`}
                  className="max-h-80 space-y-0.5 overflow-y-auto p-0.5"
                >
                  {catalog.projects.map((option) => (
                    <WorkspaceOption
                      key={option.project.id}
                      id={optionId(option.project.id)}
                      selected={selection === option.project.id}
                      disabled={pending}
                      icon={<ProjectFavicon project={option.project} className="size-4 shrink-0" />}
                      title={option.project.title}
                      detail={option.project.workspaceRoot}
                      badge={
                        <WorkspaceOptionBadge
                          retry={option.isRetryTarget}
                          option={option}
                          bulk={bulk}
                        />
                      }
                      onSelect={() => setPicked(option.project.id)}
                      onSubmit={() => void submit(option.project.id)}
                    />
                  ))}
                  {showScratch ? (
                    <>
                      {catalog.projects.length > 0 ? (
                        <div
                          role="presentation"
                          className="mt-1 border-t border-border px-3 pt-2 text-xs text-muted-foreground"
                        >
                          <T>Other</T>
                        </div>
                      ) : null}
                      <WorkspaceOption
                        id={optionId("scratch")}
                        selected={selection === "scratch"}
                        disabled={pending}
                        icon={
                          <FolderXIcon
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                        }
                        title={gt`No project`}
                        detail={gt`Continue in an empty folder`}
                        badge={
                          <WorkspaceOptionBadge retry={catalog.isScratchRetryTarget} bulk={bulk} />
                        }
                        onSelect={() => setPicked("scratch")}
                        onSubmit={() => void submit("scratch")}
                      />
                    </>
                  ) : null}
                </div>
                {choices.length === 0 ? (
                  <div className="space-y-2 py-4 text-center text-sm text-muted-foreground">
                    {catalog.allProjects.length === 0 &&
                    (!catalog.canMoveToScratch || candidateProjectIds) ? (
                      <T>No other projects in this environment.</T>
                    ) : (
                      <>
                        <div>
                          <T>No projects match your search.</T>
                        </div>
                        <Button type="button" size="xs" variant="outline" onClick={clearSearch}>
                          <T>Clear search</T>
                        </Button>
                      </>
                    )}
                  </div>
                ) : null}
              </>
            ) : null}
            {attempt && !pending ? (
              <Alert variant="error" size="compact">
                {bulk && attempt.movedThreadKeys.length > 0 ? (
                  <AlertTitle>{gt`Moved ${{ moved: attempt.movedThreadKeys.length }} of ${{ total: attempt.total }} threads`}</AlertTitle>
                ) : null}
                <AlertDescription>
                  {bulk ? (
                    <ul className="space-y-1">
                      {attempt.failures.map((failure) => (
                        <li key={failure.threadId} className="break-words">
                          <strong>{failure.title}</strong>: {failure.reason}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    attempt.failures[0]?.reason
                  )}
                </AlertDescription>
              </Alert>
            ) : null}
            {bulk ? (
              <div role="status" className="text-sm text-muted-foreground">
                {progress
                  ? gt`Moving ${{ done: progress.done }} of ${{ total: progress.total }}…`
                  : null}
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close} disabled={pending}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={id} disabled={!canSubmit}>
            {pending ? (
              <T>Saving…</T>
            ) : retrying && attempt ? (
              bulk ? (
                gt`Retry failed (${{ count: attempt.failures.length }})`
              ) : (
                <T>Retry</T>
              )
            ) : mode === "scratch" ? (
              <T>Continue</T>
            ) : partial ? (
              count === 1 ? (
                gt`Move remaining thread`
              ) : (
                gt`Move ${{ count }} remaining threads`
              )
            ) : count > 1 ? (
              <T>Move threads</T>
            ) : (
              <T>Move thread</T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
