import { useAtomValue } from "@effect/atom-react";
import {
  backgroundTaskLabel,
  backgroundTaskStatus,
  type BackgroundTask,
} from "@t3tools/client-runtime/state/backgroundTasks";
import { ListChecksIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { backgroundTasks } from "../state/backgroundTasks";
import { useAtomCommand } from "../state/use-atom-command";
import { useWorkspaceEnvironmentReviewPermission } from "../state/workspaceEnvironment";
import { openWorktreeEnvrcApproval } from "../worktreeEnvrcApproval";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { toastManager } from "./ui/toast";

function TaskRow({ task }: { task: BackgroundTask }) {
  const m = useMessages();
  const gt = useGT();
  const cancel = useAtomCommand(backgroundTasks.cancel, { reportFailure: false });
  const { environmentId, taskId, work, status } = task;
  const target = { environmentId, input: { cwd: work.cwd, providerRoot: work.providerRoot } };
  const canReview = useWorkspaceEnvironmentReviewPermission(target);
  return (
    <li className="flex items-center gap-3 py-2 text-xs">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium">{backgroundTaskLabel(task, m)}</div>
        <div className="wrap-anywhere text-muted-foreground">
          {task.server} · {work.cwd}
        </div>
        <div className={status === "failed" ? "text-destructive" : "text-muted-foreground"}>
          {backgroundTaskStatus(task, m)}
        </div>
      </div>
      {status === "running" && (
        <Button
          size="xs"
          variant="outline"
          onClick={async () => {
            const result = await cancel({ environmentId, input: { taskId } });
            if (result._tag === "Failure")
              toastManager.add({ type: "error", title: gt`Could not cancel task.` });
          }}
        >
          <T>Cancel</T>
        </Button>
      )}
      {canReview && work.problem === "changed" && (
        <Button size="xs" variant="outline" onClick={() => void openWorktreeEnvrcApproval(target)}>
          <T>Review again</T>
        </Button>
      )}
    </li>
  );
}

export function BackgroundTasksEntry({ workspace }: { workspace?: readonly BackgroundTask[] }) {
  const tasks = useAtomValue(backgroundTasks.list);
  const gt = useGT();
  if (!tasks.enabled) return null;
  const count = workspace?.length ?? tasks.active.length;
  const rows = workspace ?? [...tasks.active, ...tasks.recent];
  const label = gt`Background tasks`;
  return (
    <div className="pointer-events-auto flex shrink-0 items-center">
      <Popover modal={false}>
        <PopoverTrigger
          render={
            <Button
              size={workspace ? "xs" : "icon-sm"}
              variant="ghost"
              title={label}
              aria-label={
                workspace ? undefined : count ? gt`Background tasks (${{ count }} active)` : label
              }
            />
          }
        >
          <ListChecksIcon className="size-4" />
          {workspace ? (
            <span className="max-sm:sr-only">
              <T>Loading direnv…</T>
            </span>
          ) : (
            count > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-3.5 rounded-full bg-primary px-0.5 text-center text-3xs/3.5 tabular-nums text-primary-foreground">
                {count}
              </span>
            )
          )}
        </PopoverTrigger>
        <PopoverPopup width="md" align="start">
          <PopoverTitle>{label}</PopoverTitle>
          {count > 0 && (
            <p className="mt-1 text-xs text-muted-foreground">
              <T>Cancelling stops launches waiting for this environment.</T>
            </p>
          )}
          <ul
            aria-live="polite"
            className="mt-1 max-h-[60dvh] divide-y divide-border overflow-y-auto"
          >
            {rows.map((task) => (
              <TaskRow key={task.environmentId + ":" + task.taskId} task={task} />
            ))}
          </ul>
          {tasks.reconnecting ? (
            <p role="status" className="text-xs text-muted-foreground">
              <T>Reconnecting…</T>
            </p>
          ) : (
            !rows.length && (
              <p className="text-xs text-muted-foreground">
                <T>No background tasks</T>
              </p>
            )
          )}
        </PopoverPopup>
      </Popover>
    </div>
  );
}
