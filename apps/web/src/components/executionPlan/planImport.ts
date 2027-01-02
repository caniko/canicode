import type { ScopedProjectRef } from "@t3tools/contracts";

export type StagedPlanImport = ScopedProjectRef & {
  readonly source: string;
  readonly origin: string;
};

const lifetimeMs = 5 * 60_000;
const imports = new Map<string, { plan: StagedPlanImport; expiresAt: number; timer: number }>();

export function stagePlanImport({
  environmentId,
  projectId,
  source,
  origin,
}: StagedPlanImport): string {
  // Remote HTTP origins lack randomUUID but support getRandomValues.
  const token = crypto.getRandomValues(new Uint32Array(4)).join("-");
  imports.set(token, {
    plan: { environmentId, projectId, source, origin },
    expiresAt: Date.now() + lifetimeMs,
    timer: window.setTimeout(() => imports.delete(token), lifetimeMs),
  });
  return token;
}

export function consumePlanImport(
  token: string,
  expectedScope: ScopedProjectRef,
): StagedPlanImport | null {
  const entry = imports.get(token);
  if (!entry) return null;
  imports.delete(token);
  window.clearTimeout(entry.timer);
  const { plan, expiresAt } = entry;
  return Date.now() < expiresAt &&
    plan.environmentId === expectedScope.environmentId &&
    plan.projectId === expectedScope.projectId
    ? plan
    : null;
}
