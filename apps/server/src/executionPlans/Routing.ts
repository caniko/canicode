import {
  type BindingCheckResult,
  type CatalogModel,
  isProviderAvailable,
  type ModelRoleAssignment,
  type ModelSelection,
  type ParseDiagnostic,
  PositiveInt,
  type Project,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type RoutingContext,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderModel,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import type { IsolationProfile } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { validateModelOptions, withWorkspaceModels } from "../mcp/OrchestratorMcpService.ts";
import * as Native from "../native/CanicodeNativeClient.ts";
import { Admission } from "../orchestration-v2/PolicySink.ts";
import * as Adapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ExecutionPlans from "../persistence/ExecutionPlans.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Registry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

type Role = "leaf" | "coordinator" | "reviewer";
type Candidate = {
  readonly provider: ServerProvider;
  readonly model: ServerProviderModel;
  readonly option: SelectProviderOptionDescriptor;
  // Undefined is an unmanaged host; an empty grant means no isolated reviewer.
  readonly isolatedEfforts: readonly string[] | undefined;
};
type RoutingModel = CatalogModel & {
  readonly optionId: string;
  readonly efforts: readonly string[];
  readonly reviewEfforts: readonly string[];
};

const reasoningIds = ["thinking", "effort", "reasoningEffort", "thought_level"];

type ReviewerProfile = IsolationProfile & {
  readonly readOnlyDisabled?: boolean;
  readonly reviewerEfforts?: readonly string[];
};

function reasoningOption(driver: ServerProvider["driver"], model: ServerProviderModel) {
  const requiredId =
    driver === "ohmypi" ? "thinking" : driver === "claudeAgent" ? "effort" : undefined;
  let conventional: SelectProviderOptionDescriptor | undefined;
  for (const option of model.capabilities?.optionDescriptors ?? []) {
    if (option.type !== "select" || option.role === "mode") continue;
    if (requiredId !== undefined) {
      if (option.id === requiredId) return option;
      continue;
    }
    if (option.role === "reasoning") return option;
    if (reasoningIds.includes(option.id)) conventional = option;
  }
  return conventional;
}

function requestsNonstandardMode(model: ServerProviderModel, selection: ModelSelection) {
  for (const { id, value } of selection.options ?? []) {
    if (value === false || value === "standard") continue;
    const descriptor = model.capabilities?.optionDescriptors?.find((option) => option.id === id);
    if (descriptor?.role === "mode") return true;
  }
  return false;
}

function catalogDescriptors(
  candidate: Candidate,
  efforts: readonly string[],
  reviews: readonly string[],
) {
  const { model, option } = candidate;
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  if (efforts.length === option.options.length) return descriptors;
  const options = option.options.filter(({ id }) => efforts.includes(id) || reviews.includes(id));
  const currentValue = options.some(({ id }) => id === option.currentValue)
    ? option.currentValue
    : undefined;
  return descriptors.map((descriptor) =>
    descriptor === option ? { ...option, options, currentValue } : descriptor,
  );
}

const isRoute = Schema.is(
  Schema.Struct({
    deny: Schema.optionalKey(Schema.Never),
    plan: Admission.fields.plan,
    prompt: TrimmedNonEmptyString,
    maxActiveLeaves: PositiveInt,
  }),
);

const isLedgerEffort = Schema.is(
  Schema.Literals(["low", "medium", "high", "xhigh", "max", "persistent"]),
);

// A check can contain many threads with the same route. Never reuse decisions across checks.
function policyPreflight(evaluatePolicy: Native.CanicodeNativeClient["Service"]["evaluatePolicy"]) {
  const decisions = new Map<Candidate, Map<string, boolean>>();
  let snapshot: string | null = null;
  let unavailable = false;
  const allows = Effect.fn("ExecutionPlanRouting.evaluateRoute")(function* (
    candidate: Candidate,
    role: Role,
    tier: string,
  ) {
    const { provider, model, option } = candidate;
    const effort = Registry.delegationEffort(provider.driver, { id: option.id, value: tier });
    if (unavailable || !isLedgerEffort(effort)) return false;
    const key = `${role}:${effort}`;
    const modelDecisions = decisions.get(candidate) ?? new Map<string, boolean>();
    const previous = modelDecisions.get(key);
    if (previous !== undefined) return previous;
    const response = yield* Effect.result(
      evaluatePolicy({
        operation: "route",
        input: {
          model: model.slug,
          role,
          effort,
          mode: "standard",
          grant: false,
          isolated_read_only: role === "reviewer",
        },
      }),
    );
    if (
      Result.isFailure(response) ||
      !response.success.snapshot.trim() ||
      (snapshot !== null && snapshot !== response.success.snapshot)
    ) {
      unavailable = true;
      snapshot = null;
      return false;
    }
    snapshot = response.success.snapshot;
    const { result } = response.success;
    const allowed =
      isRoute(result) &&
      result.plan.model === model.slug &&
      result.plan.driver === provider.driver &&
      (role !== "reviewer" || result.plan.route === "primary");
    modelDecisions.set(key, allowed);
    decisions.set(candidate, modelDecisions);
    return allowed;
  });
  return {
    allows,
    get snapshot() {
      return snapshot;
    },
    get unavailable() {
      return unavailable;
    },
  };
}

function policyRole(role: ModelRoleAssignment["role"]): Role {
  if (role === "reviewer" || role.startsWith("reviewer_")) return "reviewer";
  return role === "contract_architect" || role === "integrator" || role === "coordinator"
    ? "coordinator"
    : "leaf";
}

const make = Effect.gen(function* () {
  const projects = yield* Projects.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* Registry.ProviderRegistry;
  const adapters = yield* Adapters.ProviderAdapterRegistryV2;
  const plans = yield* ExecutionPlans.ExecutionPlansRepository;
  const native = yield* Native.CanicodeNativeClient;

  const projectSettings = (project: Project) =>
    settings.getSettings.pipe(
      Effect.map((current) => resolveProjectSettings(current, project.id, project).settings),
    );

  const getProjectDefault = (project: Project) =>
    projectSettings(project).pipe(Effect.map((resolved) => resolved.defaultModelSelection));

  const load = Effect.fn("ExecutionPlanRouting.load")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return yield* new Projects.ProjectNotFoundError({ projectId });
    const resolved = yield* projectSettings(project.value);
    const providers = withWorkspaceModels(
      yield* registry.getProviders,
      project.value.workspaceRoot,
      {
        failClosedUnverifiedWorkspace: true,
      },
    );
    const env = yield* HostProcess.Environment;
    const policy =
      env.CANICODE_POLICY_PACK === undefined ? undefined : policyPreflight(native.evaluatePolicy);
    const managedReviews =
      env.CANICODE_OMP_READ_ONLY_EFFORTS !== undefined ||
      env.CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS !== undefined;
    const candidates = new Map<string, Map<string, Candidate>>();
    for (const provider of providers) {
      const { instanceId, driver } = provider;
      if (
        !provider.enabled ||
        !provider.installed ||
        !isProviderAvailable(provider) ||
        provider.status === "disabled" ||
        provider.status === "error" ||
        provider.auth.status === "unauthenticated" ||
        !resolveProjectProviderInstanceEnabled(resolved, projectId, instanceId)
      ) {
        continue;
      }
      const adapter = yield* Effect.option(adapters.get(instanceId));
      if (Option.isNone(adapter) || adapter.value.driver !== driver) continue;
      const requireIsolation = !!policy || (driver === "ohmypi" && managedReviews);
      const isolated = requireIsolation && driver === "ohmypi" ? adapter.value : undefined;
      const scoped = isolated?.scopedProfile && (yield* isolated.scopedProfile);
      const readOnly = isolated?.readOnlyProfile && (yield* isolated.readOnlyProfile);
      const hidden = resolved.providerModelPreferences?.[instanceId]?.hiddenModels;
      const models = new Map<string, Candidate>();
      for (const model of provider.models) {
        if (hidden?.includes(model.slug)) continue;
        const option = reasoningOption(driver, model);
        if (!option?.options.length) continue;
        // The scoped launcher also enforces read-only mounts and wins for its exact model.
        const profile: ReviewerProfile | undefined =
          scoped?.model === model.slug ? scoped : readOnly;
        const isolatedEfforts = !requireIsolation
          ? undefined
          : profile?.model === model.slug && !profile.readOnlyDisabled
            ? (profile.reviewerEfforts ?? profile.efforts)
            : [];
        models.set(model.slug, { provider, model, option, isolatedEfforts });
      }
      candidates.set(instanceId, models);
    }
    return { candidates, policy, selection: resolved.defaultModelSelection };
  });

  const buildRoutingContext = Effect.fn("ExecutionPlanRouting.buildRoutingContext")(function* (
    projectId: ProjectId,
  ) {
    const { candidates, policy, selection } = yield* load(projectId);
    let projectDefault: ModelSelection | undefined;
    const { defaults: pins, rolesRevision } = yield* plans.getRoleDefaults(projectId);
    const catalog: RoutingModel[] = [];
    providers: for (const models of candidates.values()) {
      for (const candidate of models.values()) {
        const { provider, model, option, isolatedEfforts } = candidate;
        const efforts: string[] = [];
        const reviewEfforts: string[] = isolatedEfforts === undefined ? efforts : [];
        for (const { id } of option.options) {
          if (!policy) {
            efforts.push(id);
            if (isolatedEfforts?.includes(id)) reviewEfforts.push(id);
            continue;
          }
          // Either run role can use a catalog entry. Check the actual role again at binding time.
          if (
            (yield* policy.allows(candidate, "leaf", id)) ||
            (yield* policy.allows(candidate, "coordinator", id))
          ) {
            efforts.push(id);
          }
          if (isolatedEfforts?.includes(id) && (yield* policy.allows(candidate, "reviewer", id))) {
            reviewEfforts.push(id);
          }
          if (policy.unavailable) break providers;
        }
        if (!efforts.length && !reviewEfforts.length) continue;
        if (
          selection?.instanceId === provider.instanceId &&
          selection.model === model.slug &&
          !(policy && requestsNonstandardMode(model, selection)) &&
          (yield* Effect.isSuccess(
            validateModelOptions(provider, model.slug, selection.options, model),
          ))
        ) {
          const tier = selection.options?.find(({ id }) => id === option.id)?.value;
          if (tier === undefined || (typeof tier === "string" && efforts.includes(tier))) {
            projectDefault = selection;
          }
        }
        catalog.push({
          instanceId: provider.instanceId,
          model: model.slug,
          optionDescriptors: catalogDescriptors(candidate, efforts, reviewEfforts),
          optionId: option.id,
          efforts,
          reviewEfforts,
        });
      }
    }
    const defaults: RoutingContext["defaults"][number][] = [];
    const unavailableRoles: { role: ModelRoleAssignment["role"]; effort: string }[] = [];
    for (const saved of pins) {
      if (policy?.unavailable) break;
      const [instanceId, model, effort] = saved.pin;
      // A filtered pin must never turn into permission to use a different model or tier.
      if (candidates.get(instanceId)?.has(model)) defaults.push(saved);
      else unavailableRoles.push({ role: saved.role, effort });
    }
    const context = {
      rolesRevision,
      defaults: policy?.unavailable ? [] : defaults,
      ...(unavailableRoles.length ? { unavailableRoles } : {}),
      catalog: policy?.unavailable ? [] : catalog,
      ...(projectDefault && !policy?.unavailable ? { projectDefault } : {}),
      policyRequired: !!policy,
      policySnapshot: policy?.snapshot ?? null,
    };
    return context satisfies RoutingContext;
  });

  const checkBindings = Effect.fn("ExecutionPlanRouting.checkBindings")(function* (
    projectId: ProjectId,
    bindings: readonly BindingCheckResult[],
  ) {
    const { candidates, policy } = yield* load(projectId);
    const results: BindingCheckResult[] = [];
    const diagnostics: ParseDiagnostic[] = [];
    for (const binding of bindings) {
      const before = diagnostics.length;
      for (const side of ["run", "review"] as const) {
        const assignment = binding[side];
        const { selection, effort } = assignment;
        const candidate = candidates.get(selection.instanceId)?.get(selection.model);
        function reject(code: "role" | "effort" | "policy", reason: string) {
          diagnostics.push({
            code,
            severity: "error",
            line: 1,
            column: 1,
            threadId: binding.threadId,
            field: `${side}Model`,
            message: `${selection.instanceId}/${selection.model} at ${effort}: ${reason}`,
            fix: `Choose an available ${side} model and an explicitly supported effort.`,
          });
        }
        if (!candidate) {
          reject("role", "Model is not selectable in this project.");
          continue;
        }
        const options = yield* Effect.result(
          validateModelOptions(
            candidate.provider,
            selection.model,
            selection.options,
            candidate.model,
          ),
        );
        if (
          Result.isFailure(options) ||
          !options.success?.some(
            (choice) => choice.id === candidate.option.id && choice.value === effort,
          ) ||
          options.success.some(({ id }) => id !== candidate.option.id && reasoningIds.includes(id))
        ) {
          reject("effort", "Options do not match the advertised reasoning choice.");
          continue;
        }
        const role = policyRole(assignment.role);
        if ((side === "review") !== (role === "reviewer")) {
          reject("role", `Role ${assignment.role} cannot be used for ${side}.`);
          continue;
        }
        if (
          role === "reviewer" &&
          candidate.isolatedEfforts !== undefined &&
          (!candidate.isolatedEfforts.includes(effort) || options.success.length !== 1)
        ) {
          reject("policy", "No read-only profile can enforce this review selection.");
          continue;
        }
        if (!policy) continue;
        if (candidate.provider.driver === "ohmypi" && effort === "auto") {
          reject("policy", "Policy requires an explicit thinking tier.");
          continue;
        }
        if (requestsNonstandardMode(candidate.model, selection)) {
          reject("policy", "Only standard mode can be preflighted.");
          continue;
        }
        if (!(yield* policy.allows(candidate, role, effort))) {
          reject(
            "policy",
            policy.unavailable
              ? "Policy could not be verified."
              : `Policy does not allow this ${role} route.`,
          );
        }
      }
      if (diagnostics.length === before) results.push(binding);
    }
    return {
      results: policy?.unavailable ? [] : results,
      diagnostics,
      policySnapshot: policy?.snapshot ?? null,
    };
  });

  return { buildRoutingContext, checkBindings, getProjectDefault };
});

export class ExecutionPlanRouting extends Context.Service<
  ExecutionPlanRouting,
  Effect.Success<typeof make>
>()("t3/executionPlans/Routing/ExecutionPlanRouting") {}

export const layer = Layer.effect(ExecutionPlanRouting, make);
