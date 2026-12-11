import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type SidebarProjectGroupingMode,
  type ThreadId,
} from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type PropsWithChildren,
} from "react";

import type { ThreadListFilters } from "../../persistence/mobile-preferences";
import { saveMobilePreferences } from "../../state/preferences";
import { threadFamilies } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import {
  buildHomeProjectScopes,
  findHomeProjectScope,
  type HomeProjectSortOrder,
} from "./homeThreadList";

export interface HomeListOptions {
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly reveal: (ScopedThreadRef & { readonly threadKey: string }) | null;
  readonly projectSortOrder: HomeProjectSortOrder;
}

export interface ResolvedHomeListOptions extends HomeListOptions {
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

function defaultHomeListOptions(filters?: ThreadListFilters): HomeListOptions {
  return {
    selectedEnvironmentId: filters?.environmentId ?? null,
    selectedProjectKey: filters?.projectKey ?? null,
    reveal: null,
    projectSortOrder:
      DEFAULT_SIDEBAR_PROJECT_SORT_ORDER === "manual"
        ? "updated_at"
        : DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  };
}

interface HomeListOptionsContextValue {
  readonly options: HomeListOptions;
  readonly updateOptions: (patch: Partial<HomeListOptions>) => void;
  readonly clearReveal: (keepThreadKey?: string) => void;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

const HomeListOptionsContext = createContext<HomeListOptionsContextValue | null>(null);

export function HomeListOptionsProvider({
  children,
  projectGroupingMode,
  savedFilters,
}: PropsWithChildren<{
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly savedFilters?: ThreadListFilters | undefined;
}>) {
  const registry = useContext(RegistryContext);
  const [optionsAtom] = useState(() => Atom.make(defaultHomeListOptions(savedFilters)));
  const options = useAtomValue(optionsAtom);
  const { reveal } = options;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep older settled search hits loaded after search closes
  useEffect(() => {
    if (reveal === null) return;
    const { environmentId, threadId } = reveal;
    const release = threadFamilies.mount(registry, environmentId, threadId);
    threadFamilies.refresh(registry, environmentId, threadId);
    return release;
  }, [registry, reveal]);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Only the scope persists; the sort order is per session. Updates read the
  // registry, so several in one event each build on the last and save it.
  const updateOptions = (patch: Partial<HomeListOptions>) => {
    const current = registry.get(optionsAtom);
    const next = { ...current, ...patch };
    registry.set(optionsAtom, next);
    if (
      next.selectedEnvironmentId !== current.selectedEnvironmentId ||
      next.selectedProjectKey !== current.selectedProjectKey
    ) {
      void savePreferences({
        threadListFilters: {
          environmentId: next.selectedEnvironmentId,
          projectKey: next.selectedProjectKey,
        },
      });
    }
  };
  const clearReveal = (keepThreadKey?: string) => {
    const reveal = registry.get(optionsAtom).reveal;
    if (reveal !== null && reveal.threadKey !== keepThreadKey) updateOptions({ reveal: null });
  };
  const value = { options, updateOptions, projectGroupingMode, clearReveal };
  return createElement(HomeListOptionsContext, { value }, children);
}

export function useRevealHomeProject(projects: ReadonlyArray<EnvironmentProject>) {
  const shared = useContext(HomeListOptionsContext);
  const workspace = useWorkspaceTabControls();
  const { setPrimarySidebarSearchQuery, revealPrimarySidebar } = useAdaptiveWorkspaceLayout();
  return (environmentId: EnvironmentId, projectId: ProjectId, threadId: ThreadId) => {
    if (shared === null) return;
    const scopes = buildHomeProjectScopes({
      projects,
      environmentId,
      projectGroupingMode: shared.projectGroupingMode,
    });
    const scope = findHomeProjectScope(scopes, `${environmentId}:${projectId}`);
    if (scope === null) return;
    shared.updateOptions({
      selectedEnvironmentId: environmentId,
      selectedProjectKey: scope.key,
      reveal: { environmentId, threadId, threadKey: `${environmentId}:${threadId}` },
    });
    setPrimarySidebarSearchQuery("");
    workspace?.cancelSearch("threads");
    workspace?.dispatch({ type: "select", tab: "threads" });
    revealPrimarySidebar();
  };
}

export function useClearHomeThreadReveal() {
  return useContext(HomeListOptionsContext)?.clearReveal;
}

export function useHomeListOptions(availableEnvironmentIds: ReadonlySet<EnvironmentId>) {
  const shared = useContext(HomeListOptionsContext);
  const [localOptions, setLocalOptions] = useState<HomeListOptions>(defaultHomeListOptions);
  const options = shared?.options ?? localOptions;
  const updateOptions =
    shared?.updateOptions ??
    ((patch: Partial<HomeListOptions>) => setLocalOptions((current) => ({ ...current, ...patch })));
  const selectedEnvironmentId =
    options.selectedEnvironmentId !== null &&
    availableEnvironmentIds.has(options.selectedEnvironmentId)
      ? options.selectedEnvironmentId
      : null;
  const availableOptions =
    selectedEnvironmentId === options.selectedEnvironmentId
      ? options
      : { ...options, selectedEnvironmentId };
  const resolvedOptions: ResolvedHomeListOptions = {
    ...availableOptions,
    projectGroupingMode: shared?.projectGroupingMode ?? "repository",
  };

  const setSelectedEnvironmentId = (value: EnvironmentId | null) => {
    updateOptions({ selectedEnvironmentId: value, reveal: null });
  };
  const setSelectedProjectKey = (value: string | null) => {
    updateOptions({ selectedProjectKey: value, reveal: null });
  };
  const setProjectSortOrder = (value: HomeProjectSortOrder) => {
    updateOptions({ projectSortOrder: value });
  };
  return {
    options: resolvedOptions,
    setSelectedEnvironmentId,
    clearReveal: shared?.clearReveal,
    setSelectedProjectKey,
    setProjectSortOrder,
  } as const;
}
