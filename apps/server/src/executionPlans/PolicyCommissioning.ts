import {
  isProviderAvailable,
  type PolicyCommissioningReport,
  type ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import type { IsolationProfile } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { withWorkspaceModels } from "../mcp/OrchestratorMcpService.ts";
import * as Native from "../native/CanicodeNativeClient.ts";
import * as Adapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Registry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

const omp = ProviderInstanceId.make("ohmypi");
const packId = "openai-astra-sol";
const isPublicModelId = Schema.is(
  Schema.Literals(["openai-codex/gpt-6.3-astra", "openai-codex/gpt-6.2-sol"]),
);
const manifestSchema = Schema.Struct({
  packId: Schema.Literal(packId),
  fileDigests: Schema.Struct({ "policy.json": Schema.String, "capabilities.json": Schema.String }),
});
const routingMode = Schema.Literals(["observation_only", "enabled"]);
const policySchema = Schema.Struct({
  settings: Schema.Struct({
    enabled: Schema.Boolean,
    commissioning_required: Schema.Boolean,
    routing: Schema.Struct({ mode: routingMode }),
    review: Schema.Struct({ route: Schema.String, effort: Schema.String }),
  }),
});
const capabilitiesSchema = Schema.Struct({
  account_verified: Schema.Boolean,
  production_ready: Schema.Boolean,
  routes: Schema.Array(
    Schema.Struct({
      route_id: Schema.String,
      display_model_id: Schema.String,
      account_available: Schema.String,
      exact_input_count: Schema.String,
    }),
  ),
});
const decodeManifest = Schema.decodeEffect(Schema.fromJsonString(manifestSchema));
const decodePolicy = Schema.decodeEffect(Schema.fromJsonString(policySchema));
const decodeCapabilities = Schema.decodeEffect(Schema.fromJsonString(capabilitiesSchema));
const isNativePolicy = Schema.is(
  Schema.Struct({
    enabled: Schema.Boolean,
    routingMode,
    models: Schema.Array(Schema.String),
    primaryModel: Schema.NullOr(Schema.String),
  }),
);

export class PolicyCommissioning extends Context.Service<
  PolicyCommissioning,
  { readonly getReport: (projectId: ProjectId) => Effect.Effect<PolicyCommissioningReport> }
>()("t3/executionPlans/PolicyCommissioning") {}

function profileReport(
  profile: IsolationProfile | undefined,
  models: ReadonlySet<string> | undefined,
): PolicyCommissioningReport["readOnlyProfile"] {
  if (profile && models?.has(profile.model)) {
    return { available: true, model: profile.model, efforts: profile.efforts, reason: null };
  }
  return {
    available: false,
    model: null,
    efforts: [],
    reason: !models
      ? "OMP is unavailable for this project."
      : !profile
        ? "OMP isolation is not configured or failed host validation."
        : "OMP does not advertise the isolation model for this project.",
  };
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const native = yield* Native.CanicodeNativeClient;
  const registry = yield* Registry.ProviderRegistry;
  const adapters = yield* Adapters.ProviderAdapterRegistryV2;
  const projects = yield* Projects.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const root = (yield* HostProcess.Environment).CANICODE_POLICY_PACK;

  const projectModels = Effect.fn("PolicyCommissioning.projectModels")(
    function* (id: ProjectId) {
      const project = yield* projects.getById(id);
      if (Option.isNone(project)) return;
      const resolved = resolveProjectSettings(
        yield* settings.getSettings,
        id,
        project.value,
      ).settings;
      if (!resolveProjectProviderInstanceEnabled(resolved, id, omp)) return;
      const provider = (yield* registry.getProviders).find((p) => p.instanceId === omp);
      if (
        !provider ||
        provider.driver !== "ohmypi" ||
        !provider.enabled ||
        !provider.installed ||
        !isProviderAvailable(provider) ||
        provider.status === "disabled" ||
        provider.status === "error" ||
        provider.auth.status === "unauthenticated" ||
        provider.modelsRetained
      ) {
        return;
      }
      const [snapshot] = withWorkspaceModels([provider], project.value.workspaceRoot, {
        failClosedUnverifiedWorkspace: true,
      });
      const hidden = resolved.providerModelPreferences?.[omp]?.hiddenModels;
      const models = new Set<string>();
      for (const { slug } of snapshot?.models ?? []) {
        if (!hidden?.includes(slug)) models.add(slug);
      }
      return models;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const decoder = new TextDecoder();
  const read = Effect.fnUntraced(function* <T>(
    base: string,
    name: string,
    decode: (text: string) => Effect.Effect<T, Schema.SchemaError>,
  ) {
    const file = path.join(base, name);
    const info = yield* fs.stat(file);
    if (info.type !== "File" || info.size > 512n * 1024n || (yield* fs.realPath(file)) !== file) {
      return;
    }
    const bytes = yield* fs.readFile(file);
    return { data: yield* decode(decoder.decode(bytes)), bytes };
  });

  // The native snapshot survives file replacement until restart. A route request would pin it.
  const activePolicy =
    root && native.hasTransport
      ? native.evaluatePolicy({ operation: "check_commissioning" }).pipe(
          Effect.map(({ pack, snapshot, result }) =>
            pack === packId && isNativePolicy(result) ? { snapshot, result } : undefined,
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.undefined;

  const checkCommissioning = Effect.fn("PolicyCommissioning.checkCommissioning")(
    function* (active: Effect.Success<typeof activePolicy>) {
      if (!root) return;
      const base = yield* fs.realPath(root);
      const manifest = yield* read(base, "manifest.json", decodeManifest);
      if (!manifest) return;
      if (active && active.snapshot !== (yield* digest.digestHex(Digest.sha256, manifest.bytes))) {
        return;
      }
      const policy = yield* read(base, "policy.json", decodePolicy);
      const capabilities = yield* read(base, "capabilities.json", decodeCapabilities);
      if (!policy || !capabilities) return;
      const pins = manifest.data.fileDigests;
      if (
        active &&
        (pins["policy.json"] !== (yield* digest.digestHex(Digest.sha256, policy.bytes)) ||
          pins["capabilities.json"] !==
            (yield* digest.digestHex(Digest.sha256, capabilities.bytes)))
      ) {
        return;
      }

      const { settings } = policy.data;
      const catalog = capabilities.data;
      const primary = catalog.routes.find((route) => route.route_id === "primary");
      const commissioned =
        !!active?.result.enabled &&
        settings.enabled &&
        settings.commissioning_required &&
        settings.review.route === "primary" &&
        settings.review.effort === "high" &&
        catalog.account_verified &&
        catalog.production_ready &&
        active.result.models.length === catalog.routes.length &&
        catalog.routes.every(
          (route, index) =>
            route.display_model_id === active.result.models[index] &&
            route.account_available === "supported" &&
            route.exact_input_count === "supported",
        ) &&
        active.result.primaryModel === primary?.display_model_id;
      return { settings, catalog, commissioned };
    },
    Effect.orElseSucceed(() => undefined),
  );

  const getReport = Effect.fn("PolicyCommissioning.getReport")(function* (projectId: ProjectId) {
    const active = yield* activePolicy;
    const pack = yield* checkCommissioning(active);
    const models = yield* projectModels(projectId);
    const adapter = models
      ? yield* adapters.get(omp).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    const worker = adapter?.driver === "ohmypi" ? adapter : undefined;
    const modelSlugMismatches: string[] = [];
    const routes =
      active?.result.models ?? pack?.catalog.routes.map((route) => route.display_model_id);
    for (const slug of routes ?? []) {
      if (!models?.has(slug)) {
        modelSlugMismatches.push(isPublicModelId(slug) ? slug : "Invalid display model ID");
      }
    }

    return {
      policyPackId: active || pack ? packId : null,
      enabled: active?.result.enabled ?? pack?.settings.enabled ?? false,
      commissioned: !!pack?.commissioned && !!worker && modelSlugMismatches.length === 0,
      routingMode: active?.result.routingMode ?? pack?.settings.routing.mode ?? null,
      modelSlugMismatches,
      readOnlyProfile: profileReport(
        worker?.readOnlyProfile && (yield* worker.readOnlyProfile),
        models,
      ),
      scopedProfile: profileReport(worker?.scopedProfile && (yield* worker.scopedProfile), models),
    };
  });

  return PolicyCommissioning.of({ getReport });
});

export const layer = Layer.effect(PolicyCommissioning, make);
