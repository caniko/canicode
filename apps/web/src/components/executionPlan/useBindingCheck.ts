import { RegistryContext } from "@effect/atom-react";
import type {
  ExecutionPlansCheckResult,
  RoutingContext,
  ScopedProjectRef,
} from "@t3tools/contracts";
import { Effect, Result } from "effect";
import { useContext, useEffect, useRef, useState } from "react";

import { check } from "./planRuntime";
import type { PlanPreview } from "./types";

interface Checked {
  key: string;
  source: string;
  result: ExecutionPlansCheckResult | null;
}

export function useBindingCheck(
  scope: ScopedProjectRef,
  routing: RoutingContext,
  {
    viewModel: preview,
    source,
    stale,
  }: { viewModel: PlanPreview | null; source: string; stale: boolean },
  enabled: boolean,
) {
  const registry = useContext(RegistryContext);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key =
    !enabled || !preview?.ready || !preview.graph?.document.threads.length
      ? null
      : JSON.stringify([
          attempt,
          routing.rolesRevision,
          routing.policySnapshot,
          preview.graph.document.threads.map(({ id }) => {
            const binding = preview.assignments[id];
            return [id, binding?.run, binding?.review];
          }),
        ]);
  const current = !stale && checked?.key === key ? checked : null;
  const inFlight = useRef<AbortController | null>(null);
  const due = useRef(0);
  const { environmentId, projectId } = scope;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only a changed binding set restarts the deadline or supersedes an RPC.
  useEffect(() => {
    if (!key) return;
    due.current = performance.now() + 350;
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [key]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Wait for the worker to validate the source without postponing an unchanged binding check.
  useEffect(() => {
    if (!key || current || stale || inFlight.current) return;
    const delay = Math.max(0, due.current - performance.now());
    const timer = window.setTimeout(async () => {
      const controller = new AbortController();
      inFlight.current = controller;
      const request = check.run(registry, { environmentId, input: { projectId, source } });
      const result = await Effect.runPromise(Effect.result(request), {
        signal: controller.signal,
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) throw error;
      });
      if (!controller.signal.aborted && result) {
        inFlight.current = null;
        setChecked({
          key,
          source,
          result: Result.isSuccess(result) ? result.success : null,
        });
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [key, current, stale, registry, environmentId, projectId, source]);

  // Binding tuples survive prose edits; source offsets and validation errors do not.
  const sameSource = current?.source === source;
  const rejected =
    current?.result &&
    (!current.result.graph || current.result.diagnostics.some((d) => d.severity === "error"));
  return {
    result: !sameSource && rejected ? null : (current?.result ?? null),
    diagnostics: sameSource ? current?.result?.diagnostics : undefined,
    failed: current?.result === null || (!sameSource && !!rejected),
    pending: key !== null && !current,
    retry: () => setAttempt((value) => value + 1),
  };
}
