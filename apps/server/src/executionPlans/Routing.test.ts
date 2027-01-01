import { describe, expect, it } from "@effect/vitest";
import {
  type BindingCheckResult,
  DEFAULT_SERVER_SETTINGS,
  type ModelRoleAssignment,
  ModelRoleId,
  PlanThreadId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";
import type { IsolationProfile } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as Native from "../native/CanicodeNativeClient.ts";
import * as Core from "../orchestration-v2/CoreSink.ts";
import * as Policy from "../orchestration-v2/PolicySink.ts";
import * as Adapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ExecutionPlans from "../persistence/ExecutionPlans.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Registry from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as Routing from "./Routing.ts";

const projectId = ProjectId.make("project");
const now = "2026-01-01T00:00:00Z";
const slug = "openai-codex/test-model";
const profile: IsolationProfile = {
  model: slug,
  root: "/private",
  launcher: "/private/launcher",
  efforts: ["high", "xhigh"],
  defaultEffort: "high",
};

function model(
  name: string,
  optionId: string,
  tiers = ["auto", "high", "xhigh"],
): ServerProviderModel {
  return {
    name,
    slug: name,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: optionId,
          label: "Reasoning",
          type: "select",
          options: tiers.map((id) => ({ id, label: id })),
        },
        { id: "fast", label: "Fast", type: "boolean", role: "mode" },
      ],
    },
  };
}

function provider(driver: string, models: ServerProvider["models"]): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    checkedAt: now,
    auth: { status: "authenticated", email: "private@example.org", profileId: "private-account" },
    models,
    slashCommands: [],
    skills: [],
  };
}
const omp = provider("ohmypi", [model(slug, "thinking")]);
const claude = provider("claudeAgent", [model("opus", "effort")]);
const codex = provider("codex", [model("astra", "reasoningEffort")]);

function assignment(
  role: string,
  effort: string,
  instance = omp,
  id = "thinking",
): ModelRoleAssignment {
  return {
    role: ModelRoleId.make(role),
    effort,
    source: "thread",
    freshContext: true,
    selection: {
      instanceId: instance.instanceId,
      model: instance.models[0]!.slug,
      options: [{ id, value: effort }],
    },
  };
}
const pair: BindingCheckResult = {
  threadId: PlanThreadId.make("T1"),
  run: assignment("worker_complex", "xhigh"),
  review: assignment("reviewer_standard", "high"),
};
const allowed = {
  plan: { driver: "ohmypi", model: slug, route: "primary", inspection: false, prediction: null },
  prompt: "private prompt",
  maxActiveLeaves: 4,
};
const envelope = { pack: "openai", version: "1", snapshot: "snapshot-1" };

function fixture(
  input: {
    providers?: readonly ServerProvider[];
    settings?: Partial<ServerSettings>;
    active?: boolean;
    managedReviews?: boolean;
    scoped?: IsolationProfile;
    readOnly?: IsolationProfile;
    evaluate?: Native.CanicodeNativeClient["Service"]["evaluatePolicy"];
  } = {},
) {
  const providers = input.providers ?? [omp];
  const evaluatePolicy = vi.fn<Native.CanicodeNativeClient["Service"]["evaluatePolicy"]>(
    input.evaluate ?? (() => Effect.succeed({ ...envelope, result: allowed })),
  );
  const invokeCore = vi.fn(() => Effect.die("Unexpected core invocation"));
  const layer = Routing.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Projects.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Project",
              workspaceRoot: "/project",
              defaultModelSelection: null,
              scripts: [],
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
            }),
        }),
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...input.settings }),
        }),
        Layer.mock(Registry.ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
        Adapters.layerFromAdapters(
          providers.map(({ instanceId, driver }) => ({
            instanceId,
            driver,
            scopedProfile: Effect.succeed(input.scoped),
            readOnlyProfile: Effect.succeed(input.readOnly),
            getCapabilities: () => Effect.die("Unexpected capability probe"),
            planSelectionTransition: () => Effect.die("Unexpected transition"),
            openSession: () => Effect.die("Unexpected session"),
          })),
        ),
        Layer.mock(ExecutionPlans.ExecutionPlansRepository)({
          getRoleDefaults: () =>
            Effect.succeed({
              defaults: [{ role: pair.run.role, pin: [omp.instanceId, slug, "xhigh"] }],
              rolesRevision: 7,
            }),
        }),
        Layer.mock(Native.CanicodeNativeClient)({
          hasTransport: true,
          allowedCidrs: undefined,
          evaluatePolicy,
          invokeCore,
        }),
      ),
    ),
  );
  return {
    layer: Layer.merge(
      layer,
      Layer.succeed(
        HostProcess.Environment,
        {
          ...(input.active && { CANICODE_POLICY_PACK: "/private/pack" }),
          ...(input.managedReviews && {
            CANICODE_OMP_READ_ONLY_EFFORTS: "high,xhigh",
            CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS: "low,medium,high,xhigh",
          }),
        },
      ),
    ),
    evaluatePolicy,
    invokeCore,
  };
}

describe("ExecutionPlanRouting", () => {
  it.effect("enforces each isolated model's reviewer tiers without a native policy pack", () => {
    const astra = "openai-codex/gpt-6.3-astra";
    const neon = "antigravity/gemini-4-neon";
    const all = ["off", "auto", "low", "medium", "high", "xhigh", "max"];
    const grants = [
      [astra, ["low", "medium", "high", "xhigh"]],
      [neon, ["high", "xhigh"]],
      ["unbound", []],
    ] as const;
    const instance = provider("ohmypi", grants.map(([id]) => model(id, "thinking", all)));
    const scoped = {
      ...profile,
      model: astra,
      efforts: ["medium", "high", "xhigh"],
      reviewerEfforts: grants[0][1],
    };
    const { layer, evaluatePolicy } = fixture({
      managedReviews: true,
      providers: [instance],
      scoped,
      readOnly: { ...profile, model: neon },
    });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      const { catalog } = yield* service.buildRoutingContext(projectId);
      const run = assignment("worker_standard", "high", instance);
      for (const [id, tiers] of grants) {
        expect(catalog.find((entry) => entry.model === id)?.reviewEfforts).toEqual(tiers);
        for (const effort of all) {
          const review = assignment("reviewer_standard", effort, instance);
          const binding = {
            ...pair,
            run,
            review: { ...review, selection: { ...review.selection, model: id } },
          };
          const result = yield* service.checkBindings(projectId, [binding]);
          if (tiers.some((tier) => tier === effort)) {
            expect(result.results).toEqual([binding]);
          } else {
            expect(result.results).toEqual([]);
            expect(result.diagnostics).toMatchObject([{ field: "reviewModel", code: "policy" }]);
          }
        }
      }
      expect(evaluatePolicy).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the project's visible workspace catalog for both discovery and checks", () => {
    const hidden = model("hidden-model", "thinking");
    const hiddenCustom = { ...model("private-custom", "thinking"), isCustom: true };
    const { layer } = fixture({
      providers: [
        {
          ...omp,
          models: [model("machine-only", "thinking")],
          workspaceSnapshots: [
            {
              cwd: "/project",
              checkedAt: now,
              slashCommands: [],
              skills: [],
              models: [hidden, hiddenCustom, ...omp.models],
            },
          ],
        },
        { ...claude, enabled: false },
        codex,
      ],
      settings: {
        providerModelPreferences: {
          [omp.instanceId]: { hiddenModels: [hidden.slug, hiddenCustom.slug], modelOrder: [] },
        },
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: { [codex.instanceId]: { enabled: false } },
            defaultModelSelection: pair.run.selection,
          },
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      const context = yield* service.buildRoutingContext(projectId);
      expect(context).toMatchObject({
        rolesRevision: 7,
        defaults: [{ role: pair.run.role, pin: [omp.instanceId, slug, "xhigh"] }],
        projectDefault: pair.run.selection,
        policySnapshot: null,
      });
      expect(context.catalog).toEqual([
        {
          instanceId: omp.instanceId,
          model: slug,
          optionId: "thinking",
          efforts: ["auto", "high", "xhigh"],
          reviewEfforts: ["auto", "high", "xhigh"],
          optionDescriptors: omp.models[0]!.capabilities!.optionDescriptors,
        },
      ]);
      expect(JSON.stringify(context)).not.toMatch(/private|hidden-model|machine-only/);
      const checked = yield* service.checkBindings(projectId, [
        {
          ...pair,
          run: assignment("worker_standard", "high", codex, "reasoningEffort"),
          review: assignment("reviewer_standard", "high", claude, "effort"),
        },
        {
          ...pair,
          threadId: PlanThreadId.make("T2"),
          run: { ...pair.run, selection: { ...pair.run.selection, model: hidden.slug } },
        },
      ]);
      expect(checked.results).toEqual([]);
      expect(checked.diagnostics.map(({ code }) => code)).toEqual(["role", "role", "role"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("removes hidden role pins without changing the saved revision", () => {
    const { layer } = fixture({
      settings: {
        providerModelPreferences: {
          [omp.instanceId]: { hiddenModels: [slug], modelOrder: [] },
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      const context = yield* service.buildRoutingContext(projectId);
      expect(context).toMatchObject({
        catalog: [],
        defaults: [],
        unavailableRoles: [{ role: pair.run.role, effort: "xhigh" }],
        rolesRevision: 7,
      });
      expect(JSON.stringify(context)).not.toContain(slug);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "allows ordinary fresh reviews and advertised auto without a pack, but validates every descriptor",
    () => {
      const { layer, evaluatePolicy } = fixture({
        providers: [
          { ...omp, models: [...omp.models, model("wrong-omp", "effort")] },
          { ...claude, models: [...claude.models, model("wrong-claude", "thinking")] },
          codex,
        ],
      });
      return Effect.gen(function* () {
        const service = yield* Routing.ExecutionPlanRouting;
        const context = yield* service.buildRoutingContext(projectId);
        expect(context.catalog.map((m) => m.optionId)).toEqual([
          "thinking",
          "effort",
          "reasoningEffort",
        ]);
        const valid = {
          ...pair,
          run: assignment("worker_standard", "auto"),
          review: assignment("reviewer_standard", "high", claude, "effort"),
        };
        const checked = yield* service.checkBindings(projectId, [
          valid,
          {
            threadId: PlanThreadId.make("T2"),
            run: assignment("worker_standard", "high", omp, "effort"),
            review: { ...pair.review, effort: "xhigh" },
          },
          {
            threadId: PlanThreadId.make("T3"),
            run: {
              ...pair.run,
              selection: {
                ...pair.run.selection,
                options: [...pair.run.selection.options!, { id: "fast", value: "yes" }],
              },
            },
            review: {
              ...pair.review,
              selection: {
                ...pair.review.selection,
                options: [...pair.review.selection.options!, ...pair.review.selection.options!],
              },
            },
          },
        ]);
        expect(checked.results).toEqual([valid]);
        expect(checked.diagnostics.map(({ code }) => code)).toEqual([
          "effort",
          "effort",
          "effort",
          "effort",
        ]);
        expect(checked.policySnapshot).toBeNull();
        expect(evaluatePolicy).not.toHaveBeenCalled();
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "preflights explicit routes without reserving or recording; denies xhigh review without downgrading",
    () => {
      const auto = assignment("worker_standard", "auto");
      const { layer, evaluatePolicy, invokeCore } = fixture({
        active: true,
        scoped: profile,
        settings: { defaultModelSelection: auto.selection },
        evaluate: ({ input }) => {
          const route = input as { model: string; role: string; effort: string };
          const denied =
            route.model === slug && route.role === "reviewer" && route.effort === "xhigh";
          return Effect.succeed({
            ...envelope,
            result: denied ? { deny: "CAPABILITY_UNSUPPORTED" } : allowed,
          });
        },
      });
      return Effect.gen(function* () {
        using core = vi.spyOn(Core, "CoreSink");
        using policy = vi.spyOn(Policy, "policySink");
        const service = yield* Routing.ExecutionPlanRouting;
        const context = yield* service.buildRoutingContext(projectId);
        expect(context.catalog).toMatchObject([
          { efforts: ["high", "xhigh"], reviewEfforts: ["high"] },
        ]);
        expect(context.policySnapshot).toBe("snapshot-1");
        expect(JSON.stringify(context)).not.toMatch(/private|auto/);
        expect(context.projectDefault).toBeUndefined();
        const blocked = {
          threadId: PlanThreadId.make("T2"),
          run: assignment("integrator", "high"),
          review: assignment("reviewer_adversarial", "xhigh"),
        };
        const checked = yield* service.checkBindings(projectId, [
          pair,
          blocked,
          {
            ...pair,
            threadId: PlanThreadId.make("T3"),
            run: auto,
          },
          {
            ...pair,
            threadId: PlanThreadId.make("T4"),
            review: assignment("reviewer_standard", "auto"),
          },
          {
            ...pair,
            threadId: PlanThreadId.make("T5"),
            run: {
              ...pair.run,
              selection: {
                ...pair.run.selection,
                options: [...pair.run.selection.options!, { id: "fast", value: true }],
              },
            },
          },
        ]);
        expect(checked.results).toEqual([pair]);
        expect(checked.policySnapshot).toBe(context.policySnapshot);
        expect(checked.diagnostics).toMatchObject([
          {
            code: "policy",
            threadId: "T2",
            field: "reviewModel",
            message: expect.stringContaining("xhigh"),
          },
          {
            code: "policy",
            threadId: "T3",
            field: "runModel",
            message: expect.stringContaining("auto"),
          },
          {
            code: "policy",
            threadId: "T4",
            field: "reviewModel",
            message: expect.stringContaining("auto"),
          },
          { code: "policy", threadId: "T5", field: "runModel" },
        ]);
        const routes = evaluatePolicy.mock.calls.map(([request]) => request);
        for (const [role, effort] of [
          ["leaf", "xhigh"],
          ["coordinator", "high"],
          ["reviewer", "high"],
          ["reviewer", "xhigh"],
        ]) {
          expect(routes).toContainEqual({
            operation: "route",
            input: {
              role,
              effort,
              model: slug,
              mode: "standard",
              grant: false,
              isolated_read_only: role === "reviewer",
            },
          });
        }
        expect(routes.every(({ operation }) => operation === "route")).toBe(true);
        expect(routes).not.toContainEqual(
          expect.objectContaining({ input: expect.objectContaining({ effort: "auto" }) }),
        );
        expect(core).not.toHaveBeenCalled();
        expect(policy).not.toHaveBeenCalled();
        expect(invokeCore).not.toHaveBeenCalled();
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("rejects swapped roles before a reviewer can be authorized as a leaf", () => {
    const { layer, evaluatePolicy } = fixture({ active: true, scoped: profile });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      const checked = yield* service.checkBindings(projectId, [
        {
          threadId: pair.threadId,
          run: assignment("reviewer_adversarial", "xhigh"),
          review: assignment("worker_standard", "high"),
        },
      ]);
      expect(checked.results).toEqual([]);
      expect(checked.diagnostics).toMatchObject([
        { code: "role", field: "runModel", message: expect.stringContaining("xhigh") },
        { code: "role", field: "reviewModel" },
      ]);
      expect(evaluatePolicy).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps coordinator-only tiers but does not approve them for leaves", () => {
    const { layer } = fixture({
      active: true,
      readOnly: profile,
      evaluate: ({ input }) => {
        const { role, effort } = input as { role: string; effort: string };
        return Effect.succeed({
          ...envelope,
          result:
            role !== "leaf" && effort === "high" ? allowed : { deny: "CAPABILITY_UNSUPPORTED" },
        });
      },
    });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      const { catalog, defaults } = yield* service.buildRoutingContext(projectId);
      expect(defaults).toEqual([{ role: pair.run.role, pin: [omp.instanceId, slug, "xhigh"] }]);
      expect(catalog).toMatchObject([
        {
          efforts: ["high"],
          reviewEfforts: ["high"],
          optionDescriptors: [{ id: "thinking", options: [{ id: "high" }] }, { id: "fast" }],
        },
      ]);
      const coordinator = { ...pair, run: assignment("contract_architect", "high") };
      const leaf = {
        ...pair,
        threadId: PlanThreadId.make("T2"),
        run: assignment("worker_standard", "high"),
      };
      const checked = yield* service.checkBindings(projectId, [coordinator, leaf]);
      expect(checked.results).toEqual([coordinator]);
      expect(checked.diagnostics).toMatchObject([
        { code: "policy", threadId: "T2", field: "runModel" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "requires the exact launcher model and tier before attesting read-only isolation",
    () => {
      const { layer, evaluatePolicy } = fixture({
        active: true,
        scoped: { ...profile, model: "other" },
        readOnly: { ...profile, efforts: ["high"] },
      });
      return Effect.gen(function* () {
        const service = yield* Routing.ExecutionPlanRouting;
        const checked = yield* service.checkBindings(projectId, [
          pair,
          {
            ...pair,
            threadId: PlanThreadId.make("T2"),
            review: assignment("reviewer_adversarial", "xhigh"),
          },
        ]);
        expect(checked.results).toEqual([pair]);
        expect(checked.diagnostics).toMatchObject([
          { code: "policy", message: expect.stringMatching(/xhigh.*read-only/) },
        ]);
        expect(evaluatePolicy.mock.calls.map(([request]) => request.input)).not.toContainEqual(
          expect.objectContaining({ role: "reviewer", effort: "xhigh" }),
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("does not claim isolation when no profile exists", () => {
    const { layer, evaluatePolicy } = fixture({ active: true });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      expect((yield* service.buildRoutingContext(projectId)).catalog[0]?.reviewEfforts).toEqual([]);
      const checked = yield* service.checkBindings(projectId, [pair]);
      expect(checked.results).toEqual([]);
      expect(checked.diagnostics).toMatchObject([
        { code: "policy", field: "reviewModel", message: expect.stringContaining("high") },
      ]);
      for (const [request] of evaluatePolicy.mock.calls)
        expect(request.input).toMatchObject({ isolated_read_only: false });
    }).pipe(Effect.provide(layer));
  });

  it.effect("never attests isolation for a driver the delegation launcher cannot restrict", () => {
    const { layer, evaluatePolicy } = fixture({
      active: true,
      providers: [claude],
      readOnly: { ...profile, model: "opus" },
      evaluate: () =>
        Effect.succeed({
          ...envelope,
          result: { ...allowed, plan: { ...allowed.plan, driver: claude.driver, model: "opus" } },
        }),
    });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      const { catalog } = yield* service.buildRoutingContext(projectId);
      expect(catalog.find((entry) => entry.model === "opus")?.reviewEfforts).toEqual([]);
      const checked = yield* service.checkBindings(projectId, [
        {
          threadId: pair.threadId,
          run: assignment("worker_standard", "high", claude, "effort"),
          review: assignment("reviewer_standard", "high", claude, "effort"),
        },
      ]);
      expect(checked.results).toEqual([]);
      expect(checked.diagnostics).toMatchObject([{ code: "policy", field: "reviewModel" }]);
      for (const [request] of evaluatePolicy.mock.calls) {
        expect(request.input).toMatchObject({ isolated_read_only: false });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a policy redirect instead of substituting a provider or model", () => {
    const { layer } = fixture({
      active: true,
      scoped: profile,
      evaluate: () =>
        Effect.succeed({
          ...envelope,
          result: { ...allowed, plan: { ...allowed.plan, driver: "other", model: "different" } },
        }),
    });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      expect((yield* service.buildRoutingContext(projectId)).catalog).toEqual([]);
      const checked = yield* service.checkBindings(projectId, [pair]);
      expect(checked.results).toEqual([]);
      expect(checked.diagnostics.map(({ code }) => code)).toEqual(["policy", "policy"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("discards even earlier successful bindings if the policy snapshot changes", () => {
    let responses = 0;
    const { layer } = fixture({
      active: true,
      scoped: profile,
      evaluate: () =>
        Effect.succeed({
          ...envelope,
          snapshot: ++responses <= 2 ? "first" : "second",
          result: allowed,
        }),
    });
    return Effect.gen(function* () {
      const service = yield* Routing.ExecutionPlanRouting;
      const checked = yield* service.checkBindings(projectId, [
        pair,
        { ...pair, threadId: PlanThreadId.make("T2"), run: assignment("integrator", "high") },
      ]);
      expect(checked.results).toEqual([]);
      expect(checked.policySnapshot).toBeNull();
      expect(checked.diagnostics[0]).toMatchObject({ threadId: "T2", code: "policy" });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["not commissioned", "pack disabled"])(
    "fails closed on a configured pack: %s",
    (cause) => {
      const { layer } = fixture({
        active: true,
        scoped: profile,
        evaluate: () =>
          Effect.fail(new Native.NativeError({ op: "policy.evaluate", reason: "native", cause })),
      });
      return Effect.gen(function* () {
        const service = yield* Routing.ExecutionPlanRouting;
        expect(yield* service.buildRoutingContext(projectId)).toMatchObject({
          catalog: [],
          defaults: [],
          policyRequired: true,
          policySnapshot: null,
        });
        const checked = yield* service.checkBindings(projectId, [pair]);
        expect(checked.results).toEqual([]);
        expect(checked.policySnapshot).toBeNull();
        expect(checked.diagnostics).toMatchObject([
          { code: "policy", field: "runModel" },
          { code: "policy", field: "reviewModel" },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );
});
