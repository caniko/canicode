import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  ContextMenuSource,
  EnvironmentId,
  ProjectId,
  ThreadGroupId,
} from "@t3tools/contracts";
import { ChevronDownIcon, LayersIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { memo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const GROUP_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const GROUP_DOT_LABEL = {
  attention: msg({ context: "thread group status, read after its name" })`, needs you`,
  failed: msg({ context: "thread group status, read after its name" })`, failed`,
  unread: msg({ context: "thread group status, read after its name" })`, done`,
  working: msg({ context: "thread group status, read after its name" })`, working`,
} as const;

export function sidebarThreadGroupRowId(groupKey: string, section: string): string {
  return `thread-group:${section}:${groupKey}`;
}

function ThreadGroupRenameInput(props: {
  title: string;
  onTitleChange: (title: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const settledRef = useRef(false);
  const gt = useGT();
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={props.title}
      dir="auto"
      aria-label={gt`Thread group name`}
      placeholder={gt`Thread group`}
      onChange={(event) => props.onTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm bg-card px-1 text-xs font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground"
    />
  );
}

export interface SidebarThreadGroupHeaderTarget {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly groupId: ThreadGroupId;
  readonly title: string | null;
  readonly section: "pinned" | "active";
}

export const SidebarThreadGroupHeader = memo(function SidebarThreadGroupHeader(props: {
  group: SidebarThreadGroupHeaderTarget;
  threads: readonly EnvironmentThreadShell[];
  project: EnvironmentProject | null;
  projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
  projectDisplayName?: string | null | undefined;
  showProjectFavicon: boolean;
  inProjectFolder?: boolean | undefined;
  navigationParent?: string | undefined;
  collapsed: boolean;
  isGroupDropTarget?: boolean | undefined;
  isRenaming: boolean;
  renamingTitle: string;
  onToggle: (groupKey: string) => void;
  onStartRename: (group: SidebarThreadGroupHeaderTarget) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (group: SidebarThreadGroupHeaderTarget, title: string) => void;
  onCancelRename: () => void;
  onNewThread?: ((group: SidebarThreadGroupHeaderTarget) => void) | undefined;
  onContextMenu: (
    group: SidebarThreadGroupHeaderTarget,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, threads } = props;
  const rowId = sidebarThreadGroupRowId(group.key, group.section);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const dot =
    collapsed && threads.length > 0
      ? resolveSidebarFolderDot(
          threads.map((thread) => ({
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              localLastVisitedAtById[
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
              ],
            ),
          })),
        )
      : null;
  const fallbackTitle = gt({ context: "default thread group name" })`Thread group`;
  const displayTitle = group.title ?? fallbackTitle;

  return (
    <li
      data-testid="sidebar-thread-group-header"
      data-sidebar-thread-group-drop-key={group.key}
      data-sidebar-thread-group-section={group.section}
      data-sidebar-thread-group-project-id={group.projectId}
      className={cn(
        "group/thread-group relative mt-1 list-none first:mt-0",
        props.inProjectFolder && "ps-3",
      )}
    >
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={rowId}
        data-sidebar-parent={props.navigationParent}
        aria-expanded={!collapsed}
        aria-label={displayTitle}
        onClick={() => {
          if (props.isRenaming) return;
          props.onToggle(group.key);
        }}
        onDoubleClick={(event) => {
          event.stopPropagation();
          if (props.isRenaming) return;
          props.onStartRename(group);
        }}
        onKeyDown={(event) => {
          if (props.isRenaming) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            props.onToggle(group.key);
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isGroupDropTarget &&
            "bg-primary/10 ring-1 ring-inset ring-primary/70 hover:bg-primary/10",
        )}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
        {props.showProjectFavicon && props.project !== null ? (
          <ProjectFavicon
            project={props.project}
            {...(props.projectIconFallbacks === undefined
              ? {}
              : { fallbackProjects: props.projectIconFallbacks })}
            className="size-3.5 shrink-0"
          />
        ) : (
          <LayersIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
        )}
        {props.isRenaming ? (
          <ThreadGroupRenameInput
            title={props.renamingTitle}
            onTitleChange={props.onRenameTitleChange}
            onCommit={() => props.onCommitRename(group, props.renamingTitle)}
            onCancel={props.onCancelRename}
          />
        ) : (
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-sidebar-foreground/85">
            {displayTitle}
          </span>
        )}
        {props.isGroupDropTarget ? (
          <span className="shrink-0 text-2xs font-medium text-primary">
            <T>Drop to group</T>
          </span>
        ) : null}
        {!props.isGroupDropTarget && dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", GROUP_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(GROUP_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {!props.isGroupDropTarget && !props.isRenaming ? (
          <span
            className={cn(
              "text-2xs tabular-nums text-sidebar-muted-foreground",
              props.onNewThread !== undefined &&
                "group-hover/thread-group:invisible group-has-[[data-sidebar-action-for]:focus]/thread-group:invisible pointer-coarse:invisible",
            )}
          >
            {threads.length}
          </span>
        ) : null}
      </div>
      {props.onNewThread !== undefined && !props.isRenaming ? (
        <span
          className={cn(
            "absolute inset-y-0 right-1.5 flex items-center opacity-0 focus-within:opacity-100 group-hover/thread-group:opacity-100 pointer-coarse:opacity-100",
            props.isGroupDropTarget && "invisible",
          )}
        >
          <SharedTooltipTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`New thread in group`}
                onClick={() => props.onNewThread?.(group)}
              />
            }
            label={<T>New thread in group</T>}
          >
            <PlusIcon aria-hidden />
          </SharedTooltipTrigger>
        </span>
      ) : null}
    </li>
  );
});
