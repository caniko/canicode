import {
  StackActions,
  useNavigation,
  usePreventRemove,
  usePreventRemoveContext,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildThreadWorkspaceMoveCatalog,
  isThreadEligibleForWorkspaceMove,
  isThreadIdleForWorkspaceMove,
  type ThreadWorkspaceMoveSelection,
} from "@t3tools/client-runtime/thread-workspace-move";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { Toast } from "../../components/ui/Toast";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRevealHomeProject } from "../home/home-list-options";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import {
  failedThreadWorkspaceMoves,
  useCanMoveThreadWorkspace,
  type useMissingWorkspace,
} from "./useThreadWorkspace";

type WorkspaceTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly mode: "project" | "scratch";
};

export function MissingWorkspaceCard({
  thread,
  workspace,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly workspace: NonNullable<ReturnType<typeof useMissingWorkspace>>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const permitted = useCanMoveThreadWorkspace(thread.environmentId);
  const canMove = permitted && isThreadEligibleForWorkspaceMove(thread);
  const open = (mode: WorkspaceTarget["mode"]) =>
    navigation.navigate("ThreadWorkspace", {
      environmentId: thread.environmentId,
      threadId: thread.id,
      mode,
    });

  return (
    <View className="mb-2 gap-2 rounded-2xl border border-warning-border bg-warning p-3">
      <Text accessibilityRole="alert" className="font-t3-medium text-warning-foreground">
        <T>Workspace folder missing</T>
      </Text>
      <Text className="font-mono text-xs text-warning-foreground">{workspace.path}</Text>
      {canMove ? (
        <View className="gap-2">
          <Button
            label={workspace.changeProject ? gt`Change project folder` : gt`Choose folder`}
            onPress={() =>
              navigation.dispatch(
                StackActions.push("ThreadWorkspaceFolder", {
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                  mode: workspace.changeProject ? "project-directory" : "directory",
                }),
              )
            }
          />
          <Button label={gt`Continue without project`} onPress={() => open("scratch")} />
        </View>
      ) : null}
      <Button
        label={workspace.checking ? gt`Checking…` : gt`Check again`}
        disabled={workspace.checking}
        tone="text"
        onPress={workspace.check}
      />
    </View>
  );
}

function DestinationRow(props: {
  readonly leading: ReactNode;
  readonly title: string;
  readonly subtitle: string;
  readonly badge?: string | undefined;
  readonly path?: boolean;
  readonly checked: boolean;
  readonly pending: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: props.checked, disabled: props.pending }}
      disabled={props.pending}
      onPress={props.onPress}
      className={
        props.checked
          ? "flex-row items-center gap-3 rounded-xl border border-primary bg-subtle p-3"
          : "flex-row items-center gap-3 rounded-xl border border-subtle-strong p-3"
      }
    >
      {props.leading}
      <View className="min-w-0 flex-1 gap-1">
        <Text className="font-t3-medium" numberOfLines={1}>
          {props.title}
        </Text>
        <Text
          className={
            props.path
              ? "font-mono text-xs text-foreground-secondary"
              : "text-xs text-foreground-secondary"
          }
          numberOfLines={1}
          ellipsizeMode={props.path ? "middle" : "tail"}
        >
          {props.subtitle}
        </Text>
        {props.badge ? <WorkspaceBadge label={props.badge} /> : null}
      </View>
      <SymbolView
        name={props.checked ? "checkmark.circle.fill" : "circle"}
        size={21}
        tintColorClassName={props.checked ? "accent-primary" : "accent-foreground-muted"}
      />
    </Pressable>
  );
}

function WorkspaceBadge({ label }: { readonly label: string }) {
  return (
    <Text className="self-start overflow-hidden rounded-full bg-subtle-strong px-2 py-0.5 text-xs text-foreground-secondary">
      {label}
    </Text>
  );
}

export function ThreadWorkspaceSheet({ route }: StaticScreenProps<WorkspaceTarget>) {
  const { environmentId, threadId, mode } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { layout } = useAdaptiveWorkspaceLayout();
  const insets = useSafeAreaInsets();
  const thread = useThreadShell({ environmentId, threadId });
  const current = useProject(thread ? scopeProjectRef(environmentId, thread.projectId) : null);
  const allProjects = useProjects();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const revealProject = useRevealHomeProject(allProjects);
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
  const [completed, setCompleted] = useState<ThreadWorkspaceMoveSelection | null>(null);
  const retryTarget = failure?.target ?? null;
  usePreventRemove(pending, () => undefined);
  const routeKey = useRoute().key;
  const removalBlocked =
    usePreventRemoveContext().preventedRoutes[routeKey]?.preventRemove === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes a successful scratch move after native navigation releases the pending-removal guard
  useEffect(() => {
    if (completed === "scratch" && !removalBlocked && navigation.isFocused()) navigation.goBack();
  }, [completed, navigation, removalBlocked]);
  const source = thread?.worktreePath ?? current?.workspaceRoot;
  const noProject = gt`No project`;
  const searchProjects = gt`Search projects…`;
  const clearSearch = gt`Clear search`;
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
      ? gt`Finish or stop the thread's current work before moving it.`
      : (failure?.error ?? null);
  const isRetry = canSubmit && failure !== undefined && retryTarget === selected;
  const close = () => {
    if (!inFlight.current) navigation.goBack();
  };
  const title = mode === "scratch" ? gt`Continue without project` : gt`Move thread to project`;
  const submit = async (destination: ThreadWorkspaceMoveSelection | null) => {
    if (destination === null || inFlight.current || !eligible || !idle || completed !== null) return;
    const fail = (error: string) => {
      const attempt = { target: destination, error };
      failedThreadWorkspaceMoves.set(attemptKey, attempt);
      setFailure(attempt);
    };
    const target =
      destination === "scratch"
        ? ({ type: "scratch" } as const)
        : ({ type: "project", projectId: destination } as const);
    Keyboard.dismiss();
    inFlight.current = true;
    setPending(true);
    const result = await move({ environmentId, input: { threadId, target } });
    inFlight.current = false;
    setPending(false);
    if (result._tag === "Failure") {
      fail(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not change the workspace.`,
      );
      return;
    }
    failedThreadWorkspaceMoves.delete(attemptKey);
    setFailure(undefined);
    setCompleted(target.type === "project" ? result.value.projectId : "scratch");
  };
  const success =
    completed !== null && completed !== "scratch" ? (
      <View className="gap-4 px-5 pt-4">
        <Toast
          message={gt`Thread moved`}
          tone="success"
          onDismiss={close}
          action={{
            label: gt`Show in project`,
            onPress: () => {
              revealProject(environmentId, completed, threadId);
              if (layout.usesSplitView) close();
              else navigation.dispatch(StackActions.popToTop());
            },
          }}
        />
      </View>
    ) : null;
  const content = completed === null && (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) }}
      keyboardShouldPersistTaps="handled"
    >
      <Text className="text-sm text-foreground-secondary">
        {mode === "scratch" ? (
          <T>This thread will continue in an empty folder. Its conversation stays here.</T>
        ) : (
          <T>The conversation stays with the thread. Files stay in their current folder.</T>
        )}
      </Text>
      {mode === "project" && thread ? (
        <>
          <View className="gap-2 rounded-2xl border border-subtle-strong bg-subtle p-3">
            <Text className="text-xs text-foreground-secondary">{gt`Current folder`}</Text>
            <View className="flex-row items-center gap-3">
              {current && !current.isScratch ? (
                <ProjectFavicon
                  environmentId={current.environmentId}
                  projectTitle={current.title}
                  workspaceRoot={current.workspaceRoot}
                  faviconPath={current.faviconPath}
                  projectIcon={current.projectIcon}
                  size={28}
                />
              ) : (
                <SymbolView name="folder" size={28} tintColorClassName="accent-icon-muted" />
              )}
              <View className="min-w-0 flex-1 gap-1">
                <Text className="font-t3-medium" numberOfLines={1}>
                  {current && !current.isScratch ? current.title : noProject}
                </Text>
                {source ? (
                  <Text
                    className="font-mono text-xs text-foreground-secondary"
                    numberOfLines={1}
                    ellipsizeMode="middle"
                  >
                    {source}
                  </Text>
                ) : null}
              </View>
              {thread.worktreePath !== null && !current?.isScratch ? (
                <WorkspaceBadge label={gt`Worktree`} />
              ) : null}
            </View>
          </View>
          {catalog.totalEligibleCount > 1 || query !== "" ? (
            <View className="min-h-12 flex-row items-center gap-2 rounded-2xl border border-input-border bg-input px-3">
              <SymbolView
                name="magnifyingglass"
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
              <AppTextInput
                accessibilityLabel={searchProjects}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="go"
                submitBehavior="submit"
                placeholder={searchProjects}
                value={query}
                editable={!pending}
                onChangeText={setQuery}
                onSubmitEditing={() => {
                  if (inFlight.current) return;
                  if (selection !== null && selectionVisible) {
                    void submit(selection);
                  } else if (catalog.filteredCount === 1) {
                    const destination = catalog.projects[0]?.project.id ?? "scratch";
                    setSelection(destination);
                    if (selection === null) void submit(destination);
                  }
                }}
                className="min-h-0 min-w-0 flex-1 border-0 bg-transparent px-0 py-2"
              />
              {query !== "" ? (
                <Pressable
                  accessibilityLabel={clearSearch}
                  accessibilityRole="button"
                  disabled={pending}
                  hitSlop={10}
                  onPress={() => setQuery("")}
                >
                  <SymbolView
                    name="xmark.circle.fill"
                    size={18}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {catalog.totalEligibleCount === 0 ? (
            <EmptyState
              title={gt`No other projects`}
              detail={gt`Add another project in this environment to move this thread.`}
            />
          ) : catalog.filteredCount === 0 ? (
            <EmptyState
              title={gt`No matching projects`}
              detail={gt`Try a different name or folder path.`}
              actionLabel={clearSearch}
              onAction={() => setQuery("")}
            />
          ) : (
            <View className="gap-2">
              {catalog.projects.map(({ project, isRetryTarget, isReturnToRoot }) => (
                <DestinationRow
                  key={project.id}
                  leading={
                    <ProjectFavicon
                      environmentId={project.environmentId}
                      projectTitle={project.title}
                      workspaceRoot={project.workspaceRoot}
                      faviconPath={project.faviconPath}
                      projectIcon={project.projectIcon}
                      size={28}
                    />
                  }
                  title={project.title}
                  subtitle={project.workspaceRoot}
                  path
                  badge={
                    isRetryTarget
                      ? gt`Retry`
                      : isReturnToRoot
                        ? gt`Return to project root`
                        : undefined
                  }
                  checked={selection === project.id}
                  pending={pending}
                  onPress={() => setSelection(project.id)}
                />
              ))}
              {catalog.showScratch ? (
                <DestinationRow
                  leading={
                    <SymbolView name="folder" size={28} tintColorClassName="accent-icon-muted" />
                  }
                  title={noProject}
                  subtitle={gt`Continue in an empty folder`}
                  badge={catalog.isScratchRetryTarget ? gt`Retry` : undefined}
                  checked={selection === "scratch"}
                  pending={pending}
                  onPress={() => setSelection("scratch")}
                />
              ) : null}
            </View>
          )}
        </>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <Button
        label={isRetry ? gt`Retry` : mode === "scratch" ? gt`Continue` : gt`Move thread`}
        tone="primary"
        onPress={() => {
          if (canSubmit) void submit(selected);
        }}
        loading={pending}
        disabled={!canSubmit || pending}
        fullWidth
      />
    </ScrollView>
  );
  return Platform.OS === "ios" ? (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader presentation="native" title={title} onClose={close} />
      {success ?? content}
    </View>
  ) : (
    <View collapsable={false} className="flex-1 bg-header">
      <AppBar sheet title={title} hideBottomBorder onBack={close} />
      <ScreenContent>{success ?? content}</ScreenContent>
    </View>
  );
}
