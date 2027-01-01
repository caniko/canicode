import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { PlanId, PreparedPlan, ScopedProjectRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { Effect, Result } from "effect";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../ui/button";
import { PreparedPlans } from "./PreparedPlans";
import { remove, snapshotQuery, snapshotsQuery } from "./planRuntime";

interface SnapshotProps extends ScopedProjectRef {
  active: PlanId | null;
  onOpen: (id: PlanId | null) => void;
  onClone: (plan: PreparedPlan) => void;
}

export function PlanSnapshots(props: SnapshotProps) {
  const gt = useGT();
  const { active, onOpen } = props;
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="space-y-3">
      <Button
        variant="outline"
        size="sm"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {gt`Saved plans`}
      </Button>
      {expanded && <SnapshotPage {...props} />}
      {active && <Snapshot {...props} planId={active} onClose={() => onOpen(null)} />}
    </section>
  );
}

function Snapshot({
  environmentId,
  projectId,
  planId,
  onClose,
  onClone,
}: SnapshotProps & { planId: PlanId; onClose: () => void }) {
  const gt = useGT();
  const result = useAtomValue(snapshotQuery({ environmentId, input: { projectId, planId } }));
  const plan = result._tag === "Success" ? result.value.plan : null;
  return (
    <section className="space-y-2 rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-medium">{gt`Read-only snapshot`}</h2>
        <Button size="sm" variant="outline" onClick={onClose}>{gt`Close snapshot`}</Button>
        {plan && <Button size="sm" onClick={() => onClone(plan)}>{gt`Clone to draft`}</Button>}
      </div>
      {plan ? (
        <>
          <h3 className="wrap-anywhere">{plan.compiled.title}</h3>
          {plan.compiled.threads.map(({ id, run, review }) => (
            <p key={id} className="wrap-anywhere font-mono text-xs">
              {id} · {gt`Run`}: {run.selection.instanceId}/{run.selection.model} ({run.effort}) ·{" "}
              {gt`Review`}: {review.selection.instanceId}/{review.selection.model} ({review.effort})
            </p>
          ))}
          <pre className="max-h-72 overflow-auto text-xs">{plan.source}</pre>
        </>
      ) : (
        <p role="status">
          {result._tag === "Initial" ? gt`Loading snapshot…` : gt`Snapshot unavailable.`}
        </p>
      )}
    </section>
  );
}

function SnapshotPage(props: SnapshotProps & { cursor?: string }) {
  const { environmentId, projectId, active, onOpen, onClone, cursor } = props;
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const router = useRouter();
  const canDelete = useAtomValue(remove.permissionAtom(environmentId));
  const [more, setMore] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState(false);
  const list = snapshotsQuery({
    environmentId,
    input: { projectId, limit: 6, ...(cursor && { cursor }) },
  });
  const refresh = useAtomRefresh(list);
  // Fetch wave counts only for expanded pages; summaries alone do not include them.
  const [pageAtom] = useState(() =>
    Atom.make((get) => {
      const result = get(list);
      if (result._tag !== "Success") return result._tag;
      const snapshots = result.value.plans.map(({ planId }) =>
        get(snapshotQuery({ environmentId, input: { projectId, planId } })),
      );
      const plans = new Map<PlanId, PreparedPlan>();
      const summaries = result.value.plans.flatMap((summary, i) => {
        const snapshot = snapshots[i];
        if (snapshot?._tag !== "Success" || !snapshot.value.plan) return [];
        const { plan } = snapshot.value;
        plans.set(plan.planId, plan);
        return [{ ...summary, compiled: plan.compiled }];
      });
      const loading = snapshots.find((s) => s._tag === "Initial");
      if (loading) return loading._tag;
      return {
        plans,
        summaries,
        missing: snapshots.length !== summaries.length,
        next: result.value.nextCursor,
      };
    }),
  );
  const page = useAtomValue(pageAtom);

  async function deletePlan(planId: PlanId) {
    if (!window.confirm(gt`Delete this saved snapshot?`)) return;
    setDeleting(true);
    const location = router.latestLocation;
    const result = await Effect.runPromise(
      Effect.result(remove.run(registry, { environmentId, input: { projectId, planId } })),
    );
    setDeleting(false);
    setFailed(Result.isFailure(result));
    if (Result.isSuccess(result)) {
      if (active === planId && router.latestLocation === location) onOpen(null);
      refresh();
    }
  }

  if (page === "Initial") return <p role="status">{gt`Loading snapshots…`}</p>;
  if (page === "Failure") return <Button onClick={refresh}>{gt`Retry loading snapshots`}</Button>;
  return (
    <>
      {failed && <p role="alert">{gt`Could not delete the snapshot.`}</p>}
      {page.missing && <p role="alert">{gt`Some snapshots are unavailable.`}</p>}
      <PreparedPlans
        summaries={page.summaries}
        activePreparedId={active}
        hasMore={!!page.next && !more}
        onOpen={onOpen}
        onCloneToDraft={(id) => {
          const plan = page.plans.get(id);
          if (plan) onClone(plan);
        }}
        onDelete={canDelete && !deleting ? deletePlan : null}
        onLoadMore={() => setMore(true)}
      />
      {more && page.next && <SnapshotPage {...props} key={page.next} cursor={page.next} />}
    </>
  );
}
