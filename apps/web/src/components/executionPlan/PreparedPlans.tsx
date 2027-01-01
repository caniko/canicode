import type { PlanId, PreparedPlan, PreparedPlanSummary } from "@t3tools/contracts";
import { Plural, T, Var } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";

// The list RPC omits waves, so the page must include them from the saved snapshot.
type SnapshotSummary = PreparedPlanSummary & {
  readonly compiled: Pick<PreparedPlan["compiled"], "waves">;
};

interface PreparedPlansProps {
  readonly summaries: readonly SnapshotSummary[];
  readonly activePreparedId: PlanId | null;
  readonly hasMore: boolean;
  readonly onOpen: (planId: PlanId) => void;
  readonly onCloneToDraft: (planId: PlanId) => void;
  readonly onDelete: ((planId: PlanId) => void) | null;
  readonly onLoadMore: () => void;
}

const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function PreparedPlans({
  summaries,
  activePreparedId,
  hasMore,
  onOpen,
  onCloneToDraft,
  onDelete,
  onLoadMore,
}: PreparedPlansProps) {
  return (
    <section className="space-y-2">
      <h2 className="font-medium text-sm">
        <T>Saved snapshots</T>
      </h2>
      {summaries.length === 0 && !hasMore && (
        <p className="text-muted-foreground text-sm">
          <T>Prepare a plan to save a read-only snapshot here.</T>
        </p>
      )}
      <ul className="divide-y">
        {summaries.map(({ planId, title, createdAt, threadCount, compiled }) => (
          <li key={planId} aria-current={planId === activePreparedId} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="wrap-anywhere font-medium text-sm">{title}</h3>
              {planId === activePreparedId && (
                <Badge variant="secondary">
                  <T>Viewing</T>
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-xs">
              <time dateTime={createdAt}>{timestamp.format(new Date(createdAt))}</time>
              <span>
                <T>
                  <Plural n={threadCount} one="1 thread">
                    <Var>{threadCount}</Var> threads
                  </Plural>
                </T>
              </span>
              <span>
                <T>
                  <Plural n={compiled.waves.length} one="1 wave">
                    <Var>{compiled.waves.length}</Var> waves
                  </Plural>
                </T>
              </span>
            </div>
            <div role="group" aria-label={title} className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm-touch" onClick={() => onOpen(planId)}>
                <T>Inspect</T>
              </Button>
              <Button variant="secondary" size="sm-touch" onClick={() => onCloneToDraft(planId)}>
                <T>Clone to draft</T>
              </Button>
              {onDelete && (
                <Button
                  variant="ghost-destructive"
                  size="sm-touch"
                  onClick={() => onDelete(planId)}
                >
                  <T>Delete</T>
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {hasMore && (
        <Button variant="outline" size="sm" onClick={() => onLoadMore()}>
          <T>Load more</T>
        </Button>
      )}
    </section>
  );
}
