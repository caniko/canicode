import type {
  ModelRoleAssignment,
  ParseDiagnostic,
  Pin,
  PlanThreadId,
  ThreadNode,
} from "@t3tools/contracts";
import { part, Plural, select, T, useGT, Var } from "gt-react";
import { FileIcon, PinIcon, TriangleAlertIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";

const highlights = {
  idle: "border-border",
  active: "border-foreground ring-1 ring-foreground ring-inset",
  upstream: "border-info-foreground border-s-4",
  downstream: "border-success-foreground border-e-4",
  dimmed: "border-border opacity-40",
};

type Assignment = ModelRoleAssignment | Pin | null;

interface ThreadCardProps {
  thread: ThreadNode;
  route: { run: Assignment; review: Assignment } | null;
  diagnostics: readonly ParseDiagnostic[];
  highlightState: keyof typeof highlights;
  selected: boolean;
  onSelect: (id: PlanThreadId) => void;
  onHover: (id: PlanThreadId | null) => void;
}

function ModelBadge({
  phase,
  thread,
  assignment,
}: {
  phase: "run" | "review";
  thread: ThreadNode;
  assignment: Assignment;
}) {
  const gt = useGT();
  const pin = thread[`${phase}Model`];
  const hint = thread[`${phase}Hint`];
  const resolved = assignment && "selection" in assignment ? assignment : null;
  const fallback = assignment && !("selection" in assignment) ? assignment : null;
  const model =
    pin?.[1] ?? resolved?.selection.model ?? fallback?.[1] ?? hint?.model ?? thread[`${phase}Role`];
  const effort = pin?.[2] ?? resolved?.effort ?? fallback?.[2] ?? hint?.effort;
  const pinned = pin || resolved?.source === "thread";
  return (
    <span className="flex min-w-0 items-center gap-1 rounded bg-muted px-1 text-2xs leading-4">
      <span className="w-10 shrink-0 text-muted-foreground">
        {phase === "run" ? <T>Run</T> : <T>Review</T>}
      </span>
      <span className="truncate font-mono">{model}</span>
      {effort && (
        <span className="ms-auto max-w-1/3 truncate font-medium">
          {gt`${select(
            { effort },
            {
              off: "off",
              low: "low",
              medium: "medium",
              high: "high",
              xhigh: "extra high",
              max: "max",
              other: part`${{ effort }}`,
            },
          )}`}
        </span>
      )}
      {pinned && <PinIcon role="img" aria-label={gt`Explicit pin`} className="size-3 shrink-0" />}
    </span>
  );
}

export function ThreadCard({
  thread,
  route,
  diagnostics,
  highlightState,
  selected,
  onSelect,
  onHover,
}: ThreadCardProps) {
  const gt = useGT();
  const count = thread.ownedFiles.length;
  const conflict = diagnostics.find((diagnostic) => diagnostic.code === "conflict");
  const kinds = {
    contract: gt`Contract`,
    micro: gt`Micro`,
    merge: gt`Merge`,
    gate: gt`Gate`,
  };
  const tokens = thread.estPeakContext;
  return (
    <button
      type="button"
      data-thread-id={thread.id}
      data-highlight={highlightState}
      aria-pressed={selected}
      onClick={() => onSelect(thread.id)}
      onMouseEnter={() => onHover(thread.id)}
      onMouseLeave={() => onHover(null)}
      className={`flex size-full cursor-pointer flex-col justify-center gap-1 rounded-lg border bg-background p-2 text-start text-foreground shadow-xs motion-safe:transition-opacity focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-ring ${highlights[highlightState]}`}
    >
      <span className="flex w-full items-center justify-between gap-1">
        <span className="font-mono text-xs font-semibold">{thread.id}</span>
        <Badge size="sm" variant="secondary">
          {kinds[thread.kind]}
        </Badge>
      </span>
      <span className="w-full truncate text-sm font-medium leading-5">{thread.title}</span>
      <span className="flex w-full items-center gap-1 text-xs text-muted-foreground">
        <FileIcon aria-hidden className="size-3" />
        <span>
          <T>
            <Plural
              n={count}
              one={
                <>
                  <Var>{count}</Var> file
                </>
              }
            >
              <Var>{count}</Var> files
            </Plural>
          </T>
        </span>
        {conflict && (
          <TriangleAlertIcon
            role="img"
            aria-label={gt`File conflict`}
            className="size-3.5 text-warning-foreground"
          />
        )}
        <span className="ms-auto">
          <Badge size="sm" variant="outline">
            <T>
              <Var>{tokens.toLocaleString()}</Var> tokens
            </T>
          </Badge>
        </span>
      </span>
      <span className="grid w-full gap-0.5">
        <ModelBadge phase="run" thread={thread} assignment={route?.run ?? null} />
        <ModelBadge phase="review" thread={thread} assignment={route?.review ?? null} />
      </span>
    </button>
  );
}
