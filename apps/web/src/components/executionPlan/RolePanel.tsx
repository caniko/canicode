import type {
  CatalogModel,
  ExecutionPlanGraph,
  ModelRoleId,
  ModelRolePins,
  Pin,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type RoleModel = CatalogModel & {
  efforts?: readonly string[];
  reviewEfforts?: readonly string[];
};

export interface RolePanelProps {
  graph: ExecutionPlanGraph;
  catalog: readonly RoleModel[];
  defaults: ModelRolePins;
  canSaveDefaults: boolean;
  onMapRole: (role: ModelRoleId, pin: Pin | null) => void;
  onSaveDefaults: (defaults: ModelRolePins) => void;
  onResetDefaults: () => void;
}

type Side = "run" | "review";

interface ModelChoice {
  instanceId: CatalogModel["instanceId"];
  model: string;
  key: string;
  label: string;
  preferred: string | undefined;
  run: readonly string[];
  review: readonly string[];
  shared: readonly string[];
}

function modelChoice(model: RoleModel): ModelChoice {
  const reasoning = model.optionDescriptors.find(
    (option) => option.type === "select" && option.role === "reasoning",
  );
  const options = reasoning?.type === "select" ? reasoning.options : [];
  const efforts = model.efforts ?? options.map((option) => option.id);
  const review = model.reviewEfforts ?? efforts;
  const preferred =
    model.defaultOptions?.find((option) => option.id === reasoning?.id)?.value ??
    options.find((option) => option.isDefault)?.id ??
    reasoning?.currentValue;
  return {
    instanceId: model.instanceId,
    model: model.model,
    key: JSON.stringify([model.instanceId, model.model]),
    label: `${model.instanceId} / ${model.model}`,
    preferred: typeof preferred === "string" ? preferred : undefined,
    run: efforts,
    review,
    shared: review === efforts ? efforts : efforts.filter((effort) => review.includes(effort)),
  };
}

interface RoleUsage {
  affected: number;
  pinned: number;
  scope: Side | "shared" | null;
}

function countRoles(graph: ExecutionPlanGraph) {
  const groups = {
    run: new Map<ModelRoleId, RoleUsage>(),
    review: new Map<ModelRoleId, RoleUsage>(),
  };

  function usage(role: ModelRoleId, side: Side, pin: Pin | undefined) {
    const count: RoleUsage = groups.run.get(role) ??
      groups.review.get(role) ?? { affected: 0, pinned: 0, scope: null };
    if (!pin) count.scope = count.scope && count.scope !== side ? "shared" : side;
    groups[side].set(role, count);
    return count;
  }

  for (const { runRole, reviewRole, runModel, reviewModel } of graph.document.threads) {
    const runner = usage(runRole, "run", runModel);
    const reviewer = usage(reviewRole, "review", reviewModel);
    // Both selectors edit one plan pin. Count a thread once if either side inherits it.
    if (runRole === reviewRole) {
      if (runModel && reviewModel) runner.pinned++;
      else runner.affected++;
    } else {
      if (runModel) runner.pinned++;
      else runner.affected++;
      if (reviewModel) reviewer.pinned++;
      else reviewer.affected++;
    }
  }
  return groups;
}

interface RoleRowProps {
  role: ModelRoleId;
  side: Side;
  usage: RoleUsage;
  models: readonly ModelChoice[];
  pin: Pin | undefined;
  overridden: boolean;
  onMapRole: RolePanelProps["onMapRole"];
}

function RoleRow({ role, side, usage, models, pin, overridden, onMapRole }: RoleRowProps) {
  const gt = useGT();
  const { affected, pinned } = usage;
  const scope = usage.scope && usage.scope !== side ? "shared" : side;
  const selected = models.find((entry) => entry.instanceId === pin?.[0] && entry.model === pin[1]);
  const efforts = selected?.[scope] ?? [];
  return (
    <fieldset aria-label={role} className="min-w-0 space-y-1.5 py-2">
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="font-mono text-xs wrap-anywhere">{role}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {overridden ? gt`Plan override` : pin ? gt`Workspace default` : gt`Unmapped`}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {gt`${{ affected }} affected · ${{ pinned }} pinned`}
        </span>
        <div className="ms-auto">
          <Button
            variant="ghost-muted"
            size="xs"
            disabled={!overridden}
            onClick={() => onMapRole(role, null)}
          >
            {gt`Reset`}
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-[2_1_12rem]">
          <Select
            value={selected ?? null}
            itemToStringLabel={(entry) => entry.label}
            isItemEqualToValue={(a, b) => a.key === b.key}
            disabled={!models.some((entry) => entry[scope].length > 0)}
            onValueChange={(entry) => {
              if (!entry) return;
              const choices = entry[scope];
              const effort =
                choices.find((id) => id === pin?.[2]) ??
                choices.find((id) => id === entry.preferred) ??
                choices[0];
              if (effort) onMapRole(role, [entry.instanceId, entry.model, effort]);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Provider and model for ${{ role }}`}>
              <SelectValue placeholder={pin ? `${pin[0]} / ${pin[1]}` : gt`Choose model`} />
            </SelectTrigger>
            <SelectPopup>
              {models.map((entry) => (
                <SelectItem key={entry.key} value={entry} disabled={!entry[scope].length}>
                  <span className="wrap-anywhere">{entry.label}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="min-w-0 flex-[1_1_9rem]">
          <Select
            value={pin?.[2] ?? null}
            disabled={!efforts.length}
            onValueChange={(effort) => {
              if (pin && effort) onMapRole(role, [pin[0], pin[1], effort]);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Effort for ${{ role }}`}>
              <SelectValue placeholder={gt`Effort`} />
            </SelectTrigger>
            <SelectPopup>
              {efforts.map((id) => (
                <SelectItem key={id} value={id}>
                  {id}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>
    </fieldset>
  );
}

export function RolePanel({
  graph,
  catalog,
  defaults,
  canSaveDefaults,
  onMapRole,
  onSaveDefaults,
  onResetDefaults,
}: RolePanelProps) {
  const gt = useGT();
  const groups = countRoles(graph);
  const models = catalog.map(modelChoice);
  const plan = new Map<ModelRoleId, Pin>();
  for (const { role, pin } of graph.document.roles) {
    if (groups.run.has(role) || groups.review.has(role)) plan.set(role, pin);
  }
  const workspace = new Map(defaults.map(({ role, pin }) => [role, pin]));

  function saveDefaults() {
    const merged = new Map(workspace);
    for (const [role, pin] of plan) merged.set(role, pin);
    onSaveDefaults(Array.from(merged, ([role, pin]) => ({ role, pin })));
  }

  return (
    <div className="space-y-4 text-sm">
      <p className="text-xs text-muted-foreground">
        {gt`Changes apply to this plan immediately. Explicitly pinned threads keep their models.`}
      </p>
      {(["run", "review"] as const).map((side) => {
        const title = side === "run" ? gt`Run roles` : gt`Review roles`;
        return (
          <section key={side} aria-label={title}>
            <h3 className="font-medium">{title}</h3>
            <div className="divide-y">
              {Array.from(groups[side], ([role, usage]) => (
                <RoleRow
                  key={role}
                  role={role}
                  side={side}
                  usage={usage}
                  models={models}
                  pin={plan.get(role) ?? workspace.get(role)}
                  overridden={plan.has(role)}
                  onMapRole={onMapRole}
                />
              ))}
            </div>
          </section>
        );
      })}
      <div className="flex flex-wrap gap-2 border-t pt-3">
        <Button
          size="sm"
          variant="outline"
          disabled={!canSaveDefaults || !plan.size}
          onClick={saveDefaults}
        >
          {gt`Save workspace defaults`}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!canSaveDefaults || !defaults.length}
          onClick={() => onResetDefaults()}
        >
          {gt`Reset workspace defaults`}
        </Button>
      </div>
    </div>
  );
}
