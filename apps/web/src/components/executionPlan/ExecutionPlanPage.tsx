import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { hasExecutionPlansCapability } from "@t3tools/client-runtime/state/execution-plans";
import {
  AuthOrchestrationReadScope,
  BUILTIN_MODEL_ROLES,
  DEFAULT_BUDGET,
  type ExecutionPlansCheckResult,
  type ExecutionPlanStaleResolutionError,
  type ModelRoleId,
  type ModelRolePins,
  type ParseDiagnostic,
  type Pin,
  PlanId,
  type PlanThreadId,
  type RoutingContext,
  type ScopedProjectRef,
  type SourceSpan,
} from "@t3tools/contracts";
import { getRouteApi, useRouter } from "@tanstack/react-router";
import { Effect, Option, Result } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PlanCanvas } from "./PlanCanvas";
import { PlanSnapshots } from "./PlanSnapshots";
import { PlanSource } from "./PlanSource";
import { PrepareConfirmDialog } from "./PrepareConfirmDialog";
import { ReadinessBar } from "./ReadinessBar";
import { RolePanel } from "./RolePanel";
import { ThreadInspector } from "./ThreadInspector";
import { consumePlanImport } from "./planImport";
import { check, contextQuery, prepare, setDefaults } from "./planRuntime";
import type { Orientation, PlanEdit } from "./types";
import { remap, roleGraph, type RoleOverride } from "./roleEdits";
import { useBindingCheck } from "./useBindingCheck";
import { usePlanDraft } from "./usePlanDraft";

const route = getRouteApi("/_chat/execution-plans");
const offline = Atom.make(AsyncResult.initial<never>());
const localRouting: RoutingContext = {
  catalog: [],
  defaults: [],
  rolesRevision: 0,
  policySnapshot: null,
};
const localPrompt = {
  roles: BUILTIN_MODEL_ROLES,
  budget: DEFAULT_BUDGET,
  reviewPolicy: {
    freshContext: true,
    inputs: ["acceptance", "ownedDiff", "testOutput"],
    maxPasses: 1,
    maxFixCycles: 2,
  },
  handoffMaxWords: 250,
} as const;

type View = "canvas" | "split" | "source";

export function ExecutionPlanPage() {
  const gt = useGT();
  const projects = useProjects();
  const { env, project, importToken, prepared } = route.useSearch();
  const navigate = route.useNavigate();
  const selected = projects.find(
    (item) => (!env || item.environmentId === env) && (!project || item.id === project),
  );
  const key = selected && JSON.stringify([selected.environmentId, selected.id]);
  const pending = useRef<{
    env: string | undefined;
    project: string | undefined;
    token: string;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Strip the token while projects load, retaining it only for the requested scope.
  useEffect(() => {
    if (key) return;
    if (importToken) {
      pending.current = { env, project, token: importToken };
      void navigate({ replace: true, search: { env, project, prepared } });
    } else if (pending.current?.env !== env || pending.current?.project !== project) {
      pending.current = null;
    }
  }, [key, env, project, importToken, prepared, navigate]);

  function takeImport() {
    const deferred = pending.current;
    pending.current = null;
    if (importToken) return importToken;
    if (deferred && deferred.env === env && deferred.project === project) return deferred.token;
  }

  return (
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto p-3 sm:p-5">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold">{gt`Execution plan preview`}</h1>
        <div className="w-full min-w-0 sm:w-80">
          <Select
            value={key ?? null}
            onValueChange={(value) => {
              const item = projects.find((p) => JSON.stringify([p.environmentId, p.id]) === value);
              if (item) void navigate({ search: { env: item.environmentId, project: item.id } });
            }}
          >
            <SelectTrigger aria-label={gt`Project and environment`}>
              <SelectValue placeholder={gt`Choose a project`}>
                {selected ? `${selected.title} · ${selected.environmentId}` : null}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {projects.map(({ id, environmentId, title }) => {
                const value = JSON.stringify([environmentId, id]);
                return (
                  <SelectItem key={value} value={value}>
                    {title} · {environmentId}
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        </div>
      </header>
      {selected ? (
        <Preview
          key={key}
          projectId={selected.id}
          environmentId={selected.environmentId}
          takeImport={takeImport}
        />
      ) : (
        <p role="status">{gt`Choose an available project to preview a plan.`}</p>
      )}
    </main>
  );
}

function retainAssignments(ids: Set<PlanThreadId>, transferred?: Set<PlanThreadId>) {
  if (!transferred?.size) return ids;
  let retained = ids;
  for (const id of ids) {
    if (!transferred.has(id)) continue;
    if (retained === ids) retained = new Set(ids);
    retained.delete(id);
  }
  return retained;
}

interface Confirmation {
  check: ExecutionPlansCheckResult;
  requestId: string;
  source: string;
}

function Preview({
  takeImport,
  ...scope
}: ScopedProjectRef & { takeImport: () => string | undefined }) {
  const { environmentId, projectId } = scope;
  const gt = useGT();
  const { importToken, prepared } = route.useSearch();
  const navigate = route.useNavigate();
  const router = useRouter();
  const newThread = useNewThreadHandler();
  const registry = useContext(RegistryContext);
  const capability = hasExecutionPlansCapability(useServerConfigs().get(environmentId));
  const connected = Option.isSome(usePreparedConnection(environmentId));
  const readable = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canCheck = useAtomValue(check.permissionAtom(environmentId));
  const canOperate = useAtomValue(prepare.permissionAtom(environmentId));
  const canSave = useAtomValue(setDefaults.permissionAtom(environmentId));
  const remote = capability && connected && readable;
  const query = remote ? contextQuery({ environmentId, input: { projectId } }) : offline;
  const context = useAtomValue(query);
  const refresh = useAtomRefresh(query);
  const settings = context._tag === "Success" ? context.value : null;
  const routing = settings?.routing ?? localRouting;
  const [orientation, setOrientation] = useState<Orientation>("LR");
  const [view, setView] = useState<View>("split");
  const [selected, select] = useState<PlanThreadId | null>(null);
  const [dirty, setDirty] = useState(false);
  const [jump, setJump] = useState<SourceSpan | null>(null);
  const [roles, setRoles] = useState<readonly RoleOverride[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [stale, setStale] = useState<ExecutionPlanStaleResolutionError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [saving, setSaving] = useState(false);
  const draft = usePlanDraft({ ...scope, routingContext: routing, orientation, initialSource: "" });
  const { viewModel, graph, source, resetSource } = draft;
  const logical = graph && roleGraph(graph, roles);
  const thread = graph?.document.threads.find((item) => item.id === selected);
  const checked = useBindingCheck(
    scope,
    routing,
    draft,
    !!settings && !context.waiting && canCheck,
  );
  const result = checked.result;
  const localDiagnostics = viewModel?.diagnostics ?? [];
  const additional = checked.diagnostics?.filter(
    (item) =>
      !localDiagnostics.some(
        (local) =>
          local.code === item.code && local.line === item.line && local.message === item.message,
      ),
  );
  const diagnostics = additional?.length ? [...localDiagnostics, ...additional] : localDiagnostics;
  const ready =
    !!result?.graph &&
    !diagnostics.some((item) => item.severity === "error") &&
    canOperate &&
    !dirty &&
    !saving &&
    !context.waiting;
  const consumed = useRef<string | null>(null);

  function openSnapshot(id: PlanId | null) {
    void navigate({
      search: { env: environmentId, project: projectId, prepared: id ?? undefined },
    });
  }

  function loadDraft(text: string) {
    resetSource(text);
    setRoles([]);
    select(null);
    setJump(null);
    setView("split");
    setMessage(null);
    setConfirmation(null);
    setStale(null);
  }

  const importPlan = useEffectEvent(() => {
    const token = takeImport();
    if (!token) return;
    const plan = consumePlanImport(token, { environmentId, projectId });
    if (plan) loadDraft(plan.source);
    else setMessage(gt`This plan import expired or belongs to another project.`);
    if (importToken) {
      void navigate({
        replace: true,
        search: { env: environmentId, project: projectId, prepared },
      });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Claim one-use imports only on a committed route, never during render or preload.
  useEffect(() => {
    if (importToken && consumed.current === importToken) return;
    consumed.current = importToken ?? null;
    importPlan();
  }, [importToken]);

  function edit(change: PlanEdit) {
    if (draft.applyEdit(change)) {
      setMessage(null);
    } else setMessage(gt`The draft changed. Review the source and try again.`);
  }

  function mapRole(role: ModelRoleId, pin: Pin | null) {
    if (!graph || !logical || draft.stale) return;
    const mapped = remap(source, graph, logical, role, pin);
    if (!mapped) {
      setMessage(gt`Could not update this role. Check the source.`);
      return;
    }
    const overrides: RoleOverride[] = [];
    for (const entry of roles) {
      if (entry.role === role) continue;
      // A Markdown edit can transfer either side to a different role with the same pin.
      const run = retainAssignments(entry.run, mapped.override?.run);
      const review = retainAssignments(entry.review, mapped.override?.review);
      if (run === entry.run && review === entry.review) overrides.push(entry);
      else if (run.size || review.size) overrides.push({ ...entry, run, review });
    }
    if (mapped.override) overrides.push(mapped.override);
    setRoles(overrides);
    resetSource(mapped.source);
  }

  async function save(defaults: ModelRolePins) {
    setSaving(true);
    const outcome = await Effect.runPromise(
      Effect.result(
        setDefaults.run(registry, {
          environmentId,
          input: { projectId, expectedRevision: routing.rolesRevision, defaults },
        }),
      ),
    );
    setSaving(false);
    setMessage(
      Result.isFailure(outcome)
        ? gt`Could not save workspace defaults.`
        : gt`Workspace defaults saved.`,
    );
    checked.retry();
  }

  async function confirm() {
    if (
      !confirmation ||
      submitting ||
      stale ||
      !ready ||
      confirmation.source !== source ||
      confirmation.check !== result
    )
      return;
    setSubmitting(true);
    const location = router.latestLocation;
    const outcome = await Effect.runPromise(
      Effect.result(
        prepare.run(registry, {
          environmentId,
          input: {
            projectId,
            source,
            requestId: confirmation.requestId,
            expectedRolesRevision: result.rolesRevision,
            expectedPolicySnapshot: result.policySnapshot,
            expectedBindings: result.bindings,
          },
        }),
      ),
    );
    setSubmitting(false);
    if (router.latestLocation !== location) return;
    if (Result.isFailure(outcome) && outcome.failure._tag === "ExecutionPlanStaleResolutionError") {
      setStale(outcome.failure);
      return;
    }
    setConfirmation(null);
    if (Result.isSuccess(outcome) && outcome.success.plan) {
      setMessage(gt`Plan prepared.`);
      openSnapshot(outcome.success.plan.planId);
    } else {
      setMessage(
        Result.isSuccess(outcome)
          ? (outcome.success.diagnostics[0]?.message ?? gt`Plan not prepared.`)
          : gt`Could not prepare this plan. Check the connection and try again.`,
      );
    }
  }

  function reveal(diagnostic: ParseDiagnostic) {
    let start = 0;
    for (let line = 1; line < diagnostic.line; line++) {
      const end = source.indexOf("\n", start);
      if (end < 0) break;
      start = end + 1;
    }
    const end = source.indexOf("\n", start);
    setJump({
      start: start + diagnostic.column - 1,
      end: end < 0 ? source.length : end,
      line: diagnostic.line,
    });
    if (view === "canvas") setView("split");
  }

  const buttons = { canvas: gt`Canvas`, split: gt`Split`, source: gt`Source` };
  return (
    <div className="min-w-0 space-y-3">
      {!remote && (
        <p
          role="status"
          className="text-muted-foreground text-sm"
        >{gt`Local preview only. Editing is available, but this environment cannot check or save plans.`}</p>
      )}
      {remote && (
        <PlanSnapshots
          {...scope}
          active={prepared ? PlanId.make(prepared) : null}
          onOpen={openSnapshot}
          onClone={(plan) => {
            loadDraft(plan.source);
            openSnapshot(null);
          }}
        />
      )}
      {message && (
        <p role="status" className="text-sm wrap-anywhere">
          {message}
        </p>
      )}
      {(context._tag === "Failure" || checked.failed) && (
        <Button
          variant="outline"
          onClick={() => {
            refresh();
            checked.retry();
          }}
        >{gt`Retry plan check`}</Button>
      )}
      <ReadinessBar
        graph={graph}
        readiness={{
          parsePending: draft.analyzing,
          checkPending: checked.pending || (remote && context.waiting) || saving,
          stale: draft.stale || (!!settings && canCheck && !!viewModel?.ready && !result?.graph),
          inspectorDirty: dirty,
          capabilityAvailable: capability,
          connected,
          canOperate: canOperate && canCheck && !!settings,
          diagnostics,
        }}
        onJumpToDiagnostic={reveal}
        onRefreshSummary={() => edit({ type: "refresh-summary" })}
        onPrepare={() => {
          if (ready)
            setConfirmation({
              check: result,
              source,
              requestId: crypto.getRandomValues(new Uint32Array(4)).join("-"),
            });
        }}
      />
      {logical && logical.document.threads.length > 0 && (
        <details className="rounded-lg border p-3">
          <summary className="cursor-pointer text-sm font-medium">{gt`Model roles`}</summary>
          <fieldset disabled={draft.stale || saving} className="mt-3 min-w-0">
            <RolePanel
              graph={logical}
              catalog={routing.catalog}
              defaults={routing.defaults}
              canSaveDefaults={canSave && !!settings}
              onMapRole={mapRole}
              onSaveDefaults={save}
              onResetDefaults={() => save([])}
            />
          </fieldset>
        </details>
      )}
      <ToggleGroup
        aria-label={gt`Preview view`}
        value={[view]}
        onValueChange={([next]) => {
          if (next === "canvas" || next === "split" || next === "source") setView(next);
        }}
      >
        {(["canvas", "split", "source"] as const).map((mode) => (
          <Toggle key={mode} value={mode}>
            {buttons[mode]}
          </Toggle>
        ))}
      </ToggleGroup>
      <div
        className={
          view === "split"
            ? "grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(18rem,2fr)_minmax(0,3fr)]"
            : "min-w-0"
        }
      >
        {view !== "canvas" && (
          <PlanSource
            source={source}
            diagnostics={diagnostics}
            jumpToSpan={jump}
            promptConfig={{
              ...(settings?.planningPrompt ?? localPrompt),
              catalog: routing.catalog,
              policy: routing.defaults,
              unavailableRoles: routing.unavailableRoles,
            }}
            onSourceChange={(text, replacesDocument) => {
              if (replacesDocument && roles.length) setRoles([]);
              edit({ type: "replace-source", source: text });
            }}
            onOpenPlanningDraft={async (prompt) => {
              if (!(await newThread(scope, { prompt })))
                throw new Error(gt`Could not open a planning draft.`);
            }}
          />
        )}
        {view !== "source" &&
          (graph && viewModel && graph.document.threads.length ? (
            <div className="min-w-0" inert={draft.stale}>
              <PlanCanvas
                graph={graph}
                viewModel={viewModel}
                orientation={orientation}
                onOrientationChange={setOrientation}
                selectedId={selected}
                onSelect={select}
              />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{gt`Add plan Markdown in Source to see the dependency graph.`}</p>
          ))}
      </div>
      {thread && graph && viewModel && (
        <ThreadInspector
          key={thread.id}
          open
          thread={thread}
          graph={{ ...graph, assignments: viewModel.assignments, diagnostics }}
          catalog={routing.catalog}
          draftRevision={draft.revision}
          onApplyPatch={edit}
          onDirtyChange={setDirty}
          onClose={() => {
            select(null);
            setDirty(false);
          }}
        />
      )}
      <PrepareConfirmDialog
        open={!!confirmation}
        graph={
          confirmation &&
          (submitting ||
            stale ||
            (ready && confirmation.check === result && confirmation.source === source))
            ? { ...confirmation.check, graph }
            : null
        }
        warnings={diagnostics.filter((item) => item.severity === "warning")}
        staleError={stale}
        submitting={submitting}
        onConfirm={confirm}
        onCancel={() => {
          setConfirmation(null);
          if (stale) {
            setStale(null);
            refresh();
            checked.retry();
          }
        }}
      />
    </div>
  );
}
