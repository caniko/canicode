import { useAtomValue } from "@effect/atom-react";
import {
  buildHomeProjectScopes,
  findHomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { ProjectId, WorkspaceEnvironmentSnapshot } from "@t3tools/contracts";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  buildThreadWorkspaceMoveCatalog,
  isThreadEligibleForWorkspaceMove,
  isThreadIdleForWorkspaceMove,
  type ThreadWorkspaceMoveSelection,
} from "@t3tools/client-runtime/thread-workspace-move";
import { msg } from "gt-i18n";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import mesloRegular from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { SheetStackNavigationOptions } from "../../navigation/createSheetStackNavigator.tsx";
import { showChatsList } from "../../navigation/rootNavigation.ts";
import { useOptionalSplitView } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readPreferences } from "../../state/preferences.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentProjects,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";
import {
  useWorkspaceEnvironmentReview,
  useWorkspaceEnvironmentReviewAccess,
  type WorkspaceEnvironmentState,
  type WorkspaceEnvironmentTarget,
} from "../../state/workspace-environment.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard, impactHaptic } from "../../ui/uikit.ts";
import { requestRevealHomeThread, saveHomeListFilters } from "../home/home-list-filters.ts";
import {
  failedThreadWorkspaceMoves,
  type MissingWorkspaceState,
  useCanMoveThreadWorkspace,
  useThreadWorkspaceEnvironment,
} from "./useThreadWorkspace.ts";

export function MissingWorkspaceCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly workspace: MissingWorkspaceState;
}) {
  const { thread, workspace } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const permitted = useCanMoveThreadWorkspace(thread.environmentId);
  const canMove = permitted && isThreadEligibleForWorkspaceMove(thread);

  return (
    <View
      layout={{ gap: 8, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 16,
      }}
    >
      <Text fontSize={14} fontWeight="semibold" color={theme.warningForeground}>
        {m(msg("Workspace folder missing"))}
      </Text>
      <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
        {workspace.path}
      </Text>
      {canMove ? (
        <View layout={{ gap: 8 }}>
          <Button
            label={
              workspace.changeProject ? m(msg("Change project folder")) : m(msg("Choose folder"))
            }
            fullWidth
            onPress={() =>
              navigation.push("ThreadWorkspaceFolder", {
                environmentId: thread.environmentId,
                threadId: thread.id,
                mode: workspace.changeProject ? "project-directory" : "directory",
              })
            }
          />
          <Button
            label={m(msg("Continue without project"))}
            fullWidth
            onPress={() =>
              navigation.push("ThreadWorkspace", {
                environmentId: thread.environmentId,
                threadId: thread.id,
                mode: "scratch",
              })
            }
          />
        </View>
      ) : null}
      <Button
        label={workspace.checking ? m(msg("Checking…")) : m(msg("Check again"))}
        disabled={workspace.checking}
        compact
        onPress={workspace.check}
      />
    </View>
  );
}

function useWorkspaceStatusLabel(snapshot: WorkspaceEnvironmentSnapshot | undefined) {
  const m = useMessages();
  switch (snapshot?.status) {
    case "ready":
      return snapshot.source === "borrowed-provider"
        ? m(msg("Using the primary checkout's environment"))
        : m(msg("Workspace environment approved"));
    case "not-allowed":
      return m(msg(".envrc needs approval"));
    case "denied":
      return m(msg(".envrc was denied"));
    case "error":
      return m(msg("Workspace environment failed"));
    default:
      return null;
  }
}

export function WorkspaceEnvironmentCard({
  thread,
  workspace,
  inline = false,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly workspace: WorkspaceEnvironmentState;
  readonly inline?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const status = useWorkspaceStatusLabel(workspace.snapshot);
  const reload = workspace.reload;
  if (!status && !reload && !workspace.loading && !workspace.failed) return null;
  return (
    <View
      layout={workspace.blocked ? { gap: 8, padding: 12, borderWidth: 1 } : { gap: 8 }}
      style={
        workspace.blocked
          ? {
              background: theme.warningBackground,
              borderColor: theme.warningBorder,
              cornerRadius: 16,
            }
          : {}
      }
    >
      {status ? (
        <Text
          fontSize={14}
          fontWeight="semibold"
          color={workspace.blocked ? theme.warningForeground : theme.foreground}
        >
          {status}
        </Text>
      ) : null}
      {!inline && workspace.failed ? (
        <Text color={theme.foreground}>{m(msg("Could not read the workspace environment."))}</Text>
      ) : null}
      {workspace.canReview ? (
        <Button
          label={m(msg("Review & approve .envrc"))}
          disabled={workspace.loading}
          onPress={() =>
            navigation.push("ThreadWorkspace", {
              environmentId: thread.environmentId,
              threadId: thread.id,
              mode: "review-environment",
            })
          }
        />
      ) : null}
      {reload ? (
        <Button
          label={
            inline
              ? m(msg({ context: "verb, refresh workspace environment" })`Reload`)
              : m(msg("Reload workspace environment"))
          }
          disabled={workspace.loading}
          tone="text"
          compact
          onPress={async () => {
            const result = await reload();
            if (result === false)
              alert(
                m(msg("Could not reload the workspace environment.")),
                m(msg("Check the connection and try again.")),
              );
          }}
        />
      ) : null}
    </View>
  );
}

function WorkspaceEnvironmentReviewBody({
  target,
  onClose,
}: {
  readonly target: WorkspaceEnvironmentTarget;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { snapshot, review, error, approving, approved, confirm } =
    useWorkspaceEnvironmentReview(target);
  const status = useWorkspaceStatusLabel(snapshot);
  return (
    <>
      <Text font={mesloRegular} fontSize={12} color={theme.foreground} numberOfLines={0}>
        {snapshot?.canonicalCwd ?? target.input.cwd}
      </Text>
      {status ? (
        <Text
          color={snapshot?.status === "denied" ? theme.warningForeground : theme.foreground}
          numberOfLines={0}
        >
          {status}
        </Text>
      ) : null}
      {error !== null ? (
        <Text color={theme.danger} numberOfLines={0}>
          {errorDisplayMessage(error, m) ?? m(msg("Could not load the .envrc review."))}
        </Text>
      ) : approved ? null : review ? (
        <>
          <Text font={mesloRegular} fontSize={12} color={theme.foreground} numberOfLines={0}>
            {review.rcPath}
          </Text>
          <Text fontSize={12} color={theme.secondary}>
            {m(msg("Reviewed revision"))}
          </Text>
          <Text font={mesloRegular} fontSize={12} color={theme.foreground} numberOfLines={0}>
            {review.rcRevision}
          </Text>
          <Text color={theme.foreground} numberOfLines={0}>
            {m(msg("Approving allows direnv to run this file as shell code."))}
          </Text>
          <Text fontWeight="semibold" color={theme.foreground}>
            {m(msg("Redacted .envrc preview"))}
          </Text>
          <View
            layout={{ padding: 12 }}
            style={{ background: theme.subtleStrong, cornerRadius: 12 }}
          >
            <Text font={mesloRegular} fontSize={12} color={theme.foreground} numberOfLines={0}>
              {review.rcPreview}
            </Text>
          </View>
          {review.truncated ? (
            <Text color={theme.warningForeground} numberOfLines={0}>
              {m(msg("The preview is incomplete. Approval is unavailable."))}
            </Text>
          ) : null}
        </>
      ) : (
        <Text color={theme.foreground}>
          {snapshot ? m(msg("No .envrc review available.")) : m(msg("Reading .envrc…"))}
        </Text>
      )}
      {confirm ? (
        <Button
          label={m(msg("Approve .envrc"))}
          tone="primary"
          disabled={approving}
          onPress={confirm}
        />
      ) : null}
      <Button
        label={approved ? m(msg("Done")) : m(msg("Cancel"))}
        tone="text"
        disabled={approving}
        onPress={onClose}
      />
    </>
  );
}

function WorkspaceEnvironmentSheet({
  environmentId,
  threadId,
  mode,
}: DetailRoutes["ThreadWorkspace"]) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const thread = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const workspace = useThreadWorkspaceEnvironment(thread);
  const canReview = useWorkspaceEnvironmentReviewAccess(environmentId);
  const reviewMode = mode === "review-environment";
  const target = workspace.target;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar
        title={{
          text: reviewMode ? m(msg("Review & approve .envrc")) : m(msg("Workspace environment")),
        }}
      />
      <ScrollPage
        gap={12}
        paddingTop={16}
        paddingHorizontal={20}
        paddingBottom={24}
        background={theme.sheet}
      >
        {reviewMode ? (
          target && canReview ? (
            <WorkspaceEnvironmentReviewBody
              key={JSON.stringify(target.input)}
              target={target}
              onClose={() => navigation.goBack()}
            />
          ) : (
            <Text color={theme.foreground}>{m(msg("No .envrc review available."))}</Text>
          )
        ) : thread && target ? (
          <>
            <Text font={mesloRegular} fontSize={12} color={theme.foreground} numberOfLines={0}>
              {target.input.cwd}
            </Text>
            <WorkspaceEnvironmentCard thread={thread} workspace={workspace} />
          </>
        ) : null}
      </ScrollPage>
    </View>
  );
}

function WorkspaceBadge({ label }: { readonly label: string }) {
  const theme = useTheme();
  return (
    <View
      layout={{ alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 3 }}
      style={{ background: theme.subtle, cornerRadius: 10 }}
    >
      <Text fontSize={12} color={theme.secondary}>
        {label}
      </Text>
    </View>
  );
}

function DestinationRow(props: {
  readonly leading: ReactNode;
  readonly title: string;
  readonly subtitle: string;
  readonly badge?: string | undefined;
  readonly path?: boolean;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 12,
      }}
    >
      {props.leading}
      <View layout={{ flex: 1, gap: 3 }}>
        <Text fontSize={15} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
          {props.title}
        </Text>
        <Text
          {...(props.path ? { font: mesloRegular } : {})}
          fontSize={12}
          color={theme.secondary}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {props.subtitle}
        </Text>
        {props.badge ? <WorkspaceBadge label={props.badge} /> : null}
      </View>
      <Icon
        name={props.selected ? "checkmark.circle.fill" : "circle"}
        size={20}
        color={props.selected ? theme.primary : theme.iconMuted}
      />
    </Pressable>
  );
}

function WorkspaceEmptyState(props: { readonly title: string; readonly detail: string }) {
  const theme = useTheme();
  return (
    <GroupedSection>
      <View layout={{ padding: 16, gap: 6 }}>
        <Text fontSize={15} fontWeight="semibold" color={theme.foreground}>
          {props.title}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {props.detail}
        </Text>
      </View>
    </GroupedSection>
  );
}

export function ThreadWorkspaceSheet() {
  const params = useRoute().params as DetailRoutes["ThreadWorkspace"];
  const { mode } = params;
  return mode === "environment" || mode === "review-environment" ? (
    <WorkspaceEnvironmentSheet {...params} />
  ) : (
    <ThreadWorkspaceMoveSheet {...params} mode={mode} />
  );
}

function ThreadWorkspaceMoveSheet({
  environmentId,
  threadId,
  mode,
}: Omit<DetailRoutes["ThreadWorkspace"], "mode"> & {
  readonly mode: "project" | "scratch";
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const split = useOptionalSplitView();
  const focused = useIsFocused();
  const thread = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const current = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const attemptKey = `${environmentId}:${threadId}`;
  const [failure, setFailure] = useState(() => {
    const attempt = failedThreadWorkspaceMoves.get(attemptKey);
    return mode === "scratch" && attempt?.target !== "scratch" ? undefined : attempt;
  });
  const [selection, setSelection] = useState<ThreadWorkspaceMoveSelection | null>(
    () => failure?.target ?? null,
  );
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const [movedProject, setMovedProject] = useState<ProjectId | null>(null);
  const retryTarget = failure?.target ?? null;
  useLayoutEffect(
    () =>
      navigation.addListener("beforeRemove", (event) => {
        if (inFlight.current) event.preventDefault();
      }),
    [navigation],
  );
  useLayoutEffect(() => {
    const options = {
      dismissable: !pending,
      onAndroidBackPress: pending ? () => undefined : undefined,
    } satisfies SheetStackNavigationOptions;
    navigation.setOptions(options);
  }, [navigation, pending]);
  const source = thread?.worktreePath ?? current?.workspaceRoot;
  const noProject = m(msg("No project"));
  const title =
    mode === "scratch" ? m(msg("Continue without project")) : m(msg("Move thread to project"));
  const catalog = buildThreadWorkspaceMoveCatalog({
    environmentId,
    threads: thread ? [thread] : [],
    projects: allProjects,
    query,
    retryTarget,
    scratchSearchTerms: [noProject],
  });
  const selected = mode === "scratch" ? "scratch" : selection;
  const selectionVisible =
    selection === "scratch"
      ? catalog.showScratch
      : catalog.projects.some(({ project }) => project.id === selection);
  const eligible = thread != null && isThreadEligibleForWorkspaceMove(thread);
  const idle = thread != null && isThreadIdleForWorkspaceMove(thread);
  const canSubmit = eligible && idle && (mode === "scratch" || selectionVisible);
  const error = pending
    ? null
    : eligible && !idle
      ? m(msg("Finish or stop the thread's current work before moving it."))
      : (failure?.error ?? null);
  const isRetry = canSubmit && failure !== undefined && retryTarget === selected;

  const close = () => {
    if (!inFlight.current && focused && navigation.isFocused()) navigation.goBack();
  };
  const showInProject = (projectId: ProjectId) => {
    const scopes = buildHomeProjectScopes(
      {
        projects: allProjects,
        environmentId,
        projectGroupingMode: readPreferences().projectGroupingMode,
      },
      m,
    );
    const scope = findHomeProjectScope(scopes, `${environmentId}:${projectId}`);
    if (scope !== null) {
      saveHomeListFilters({ environmentId, projectKey: scope.key });
      requestRevealHomeThread({ environmentId, threadId });
    }
    const rootRoute: string | undefined = navigation.getState().routes[0]?.name;
    if (rootRoute === "ChatList") {
      if (split !== null && !split.isCollapsed) {
        close();
        split.showSidebar();
      } else {
        navigation.popToTop();
      }
    } else {
      close();
      showChatsList();
    }
  };

  const submit = async (destination: ThreadWorkspaceMoveSelection | null) => {
    if (destination === null || inFlight.current || !eligible || !idle || movedProject !== null) {
      return;
    }
    const fail = (error: string) => {
      const attempt = { target: destination, error };
      failedThreadWorkspaceMoves.set(attemptKey, attempt);
      setFailure(attempt);
    };
    const target =
      destination === "scratch"
        ? ({ type: "scratch" } as const)
        : ({ type: "project", projectId: destination } as const);
    dismissKeyboard();
    impactHaptic();
    inFlight.current = true;
    setPending(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.moveThreadWorkspace,
      { environmentId, input: { threadId, target } },
      { reportFailure: false },
    );
    inFlight.current = false;
    setPending(false);
    if (result._tag === "Failure") {
      fail(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not change the workspace.")),
      );
      return;
    }
    failedThreadWorkspaceMoves.delete(attemptKey);
    setFailure(undefined);
    if (target.type === "project") setMovedProject(result.value.projectId);
    else close();
  };

  const submitFromSearch = (submittedQuery: string) => {
    if (inFlight.current) return;
    if (submittedQuery !== query) setQuery(submittedQuery);
    const submittedCatalog = buildThreadWorkspaceMoveCatalog({
      environmentId,
      threads: thread ? [thread] : [],
      projects: allProjects,
      query: submittedQuery,
      retryTarget,
      scratchSearchTerms: [noProject],
    });
    if (selection !== null) {
      const submittedSelectionVisible =
        selection === "scratch"
          ? submittedCatalog.showScratch
          : submittedCatalog.projects.some(({ project }) => project.id === selection);
      if (submittedSelectionVisible) {
        void submit(selection);
        return;
      }
    }
    if (submittedCatalog.filteredCount === 1) {
      const destination = submittedCatalog.projects[0]?.project.id ?? "scratch";
      setSelection(destination);
      if (selection === null) void submit(destination);
    }
  };

  if (movedProject !== null) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
        <NavigationBar title={{ text: title }} />
        <ScrollPage
          gap={16}
          paddingTop={16}
          paddingBottom={24}
          paddingHorizontal={20}
          background={theme.sheet}
        >
          <Text fontSize={15} fontWeight="semibold" color={theme.foreground}>
            {m(msg("Thread moved"))}
          </Text>
          <Button
            label={m(msg("Show in project"))}
            tone="primary"
            fullWidth
            onPress={() => showInProject(movedProject)}
          />
          <Button label={m(msg("Done"))} tone="text" fullWidth onPress={close} />
        </ScrollPage>
      </View>
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar
        title={{ text: title }}
        {...(mode === "project" && thread && (catalog.totalEligibleCount > 1 || query !== "")
          ? {
              search: {
                placeholder: m(msg("Search projects…")),
                onChange: setQuery,
                onSubmit: submitFromSearch,
              },
            }
          : {})}
      />
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        <Text key="intro" fontSize={14} color={theme.secondary} numberOfLines={0}>
          {mode === "scratch"
            ? m(msg("This thread will continue in an empty folder. Its conversation stays here."))
            : m(msg("The conversation stays with the thread. Files stay in their current folder."))}
        </Text>
        {mode === "project" && thread ? (
          <GroupedSection key="source">
            <View layout={{ gap: 8, padding: 14 }}>
              <Text fontSize={12} color={theme.secondary}>
                {m(msg("Current folder"))}
              </Text>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                {current && !current.isScratch ? (
                  <ProjectFavicon
                    environmentId={current.environmentId}
                    faviconPath={current.faviconPath}
                    projectIcon={current.projectIcon}
                    projectTitle={current.title}
                    size={28}
                    workspaceRoot={current.workspaceRoot}
                  />
                ) : (
                  <Icon name="folder" size={28} color={theme.iconMuted} />
                )}
                <View layout={{ flex: 1, gap: 3 }}>
                  <Text
                    fontSize={15}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                  >
                    {current && !current.isScratch ? current.title : noProject}
                  </Text>
                  {source ? (
                    <Text
                      font={mesloRegular}
                      fontSize={12}
                      color={theme.secondary}
                      numberOfLines={1}
                      ellipsizeMode="tail"
                    >
                      {source}
                    </Text>
                  ) : null}
                </View>
                {thread.worktreePath !== null && !current?.isScratch ? (
                  <WorkspaceBadge label={m(msg("Worktree"))} />
                ) : null}
              </View>
            </View>
          </GroupedSection>
        ) : null}
        {mode === "project" && thread ? (
          catalog.totalEligibleCount === 0 ? (
            <WorkspaceEmptyState
              key="empty"
              title={m(msg("No other projects"))}
              detail={m(msg("Add another project in this environment to move this thread."))}
            />
          ) : catalog.filteredCount === 0 ? (
            <WorkspaceEmptyState
              key="no-results"
              title={m(msg("No matching projects"))}
              detail={m(msg("Try a different name or folder path."))}
            />
          ) : (
            <GroupedSection key="choices">
              {catalog.projects.map(({ project, isRetryTarget, isReturnToRoot }) => (
                <DestinationRow
                  key={project.id}
                  leading={
                    <ProjectFavicon
                      environmentId={project.environmentId}
                      faviconPath={project.faviconPath}
                      projectIcon={project.projectIcon}
                      projectTitle={project.title}
                      size={28}
                      workspaceRoot={project.workspaceRoot}
                    />
                  }
                  title={project.title}
                  subtitle={project.workspaceRoot}
                  path
                  badge={
                    isRetryTarget
                      ? m(msg("Retry"))
                      : isReturnToRoot
                        ? m(msg("Return to project root"))
                        : undefined
                  }
                  selected={selection === project.id}
                  onPress={() => {
                    if (!pending) setSelection(project.id);
                  }}
                />
              ))}
              {catalog.showScratch ? (
                <DestinationRow
                  key="scratch"
                  leading={<Icon name="folder" size={28} color={theme.iconMuted} />}
                  title={noProject}
                  subtitle={m(msg("Continue in an empty folder"))}
                  badge={catalog.isScratchRetryTarget ? m(msg("Retry")) : undefined}
                  selected={selection === "scratch"}
                  onPress={() => {
                    if (!pending) setSelection("scratch");
                  }}
                />
              ) : null}
            </GroupedSection>
          )
        ) : null}
        {error === null ? null : (
          <Text key="error" fontSize={14} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        )}
        <Button
          key="submit"
          label={
            pending
              ? m(msg("Working…"))
              : isRetry
                ? m(msg("Retry"))
                : mode === "scratch"
                  ? m(msg("Continue"))
                  : m(msg("Move thread"))
          }
          tone="primary"
          fullWidth
          disabled={pending || !canSubmit}
          onPress={() => {
            if (canSubmit) void submit(selected);
          }}
        />
      </ScrollPage>
    </View>
  );
}
