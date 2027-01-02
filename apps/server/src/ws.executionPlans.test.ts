import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  CommandId,
  EnvironmentId,
  ExecutionPlansContextResult,
  type ExecutionPlansPrepareInput,
  ModelRoleId,
  Pin,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  mcpClientScopes,
} from "@t3tools/contracts";
import type { IsolationProfile } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { generatePlanningPrompt } from "@t3tools/shared/executionPlan";
import { Cause, Context, Effect, Exit, FileSystem, Layer, Option, Schedule, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import { assert, expect, vi } from "vite-plus/test";

import { makeWsRpcProtocolClient } from "../../../packages/client-runtime/src/rpc/protocol.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ServerConfig from "./config.ts";
import * as Routing from "./executionPlans/Routing.ts";
import * as Plans from "./executionPlans/Service.ts";
import { CanicodeNativeClient } from "./native/CanicodeNativeClient.ts";
import * as Core from "./orchestration-v2/CoreSink.ts";
import * as Policy from "./orchestration-v2/PolicySink.ts";
import * as Adapters from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as Runtime from "./orchestration-v2/runtimeLayer.ts";
import * as Repository from "./persistence/ExecutionPlans.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as Enrichment from "./project/ProjectEnrichmentService.ts";
import { ProjectFaviconResolver } from "./project/ProjectFaviconResolver.ts";
import { ProjectService } from "./project/ProjectService.ts";
import { RepositoryIdentityResolver } from "./project/RepositoryIdentityResolver.ts";
import { ProviderRegistry } from "./provider/ProviderRegistry.ts";
import * as Settings from "./serverSettings.ts";
import { WorkspacePaths } from "./workspace/WorkspacePaths.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { executionPlanHandlers, WS_RPC_SERVER_OPTIONS } from "./ws.ts";

const decodeContext = Schema.decodeEffect(ExecutionPlansContextResult);
const encodeContext = Schema.encodeEffect(ExecutionPlansContextResult);

const tags = [
  WS_METHODS.executionPlansContext,
  WS_METHODS.executionPlansList,
  WS_METHODS.executionPlansGet,
  WS_METHODS.executionPlansCheck,
  WS_METHODS.executionPlansPrepare,
  WS_METHODS.executionPlansDelete,
  WS_METHODS.executionPlansSetDefaults,
] as const;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, (typeof tags)[number]> =>
      !(tags as readonly string[]).includes(tag),
  ),
);
const instanceId = ProviderInstanceId.make("ohmypi");
const model = "openai-codex/gpt-6.3-astra";
const profile: IsolationProfile = {
  root: "/unused",
  launcher: "/unused",
  model,
  efforts: ["low", "medium", "high", "xhigh"],
  defaultEffort: "high",
};
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("ohmypi"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  checkedAt: "2026-01-01T00:00:00Z",
  auth: { status: "authenticated" },
  models: [
    {
      name: model,
      slug: model,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "thinking",
            label: "Thinking",
            type: "select",
            role: "reasoning",
            options: profile.efforts.map((id) => ({ id, label: id })),
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};
const projectId = ProjectId.make("app");
const target = { projectId };
const defaults = {
  ...target,
  expectedRevision: 0,
  defaults: [
    { role: ModelRoleId.make("worker_standard"), pin: Pin.make([instanceId, model, "high"]) },
  ],
};
const base = Layer.merge(Runtime.layerProjectService, Repository.layer).pipe(
  Layer.provideMerge(Enrichment.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([provider]) }),
      Layer.mock(WorkspacePaths)({ normalizeWorkspaceRoot: Effect.succeed }),
      Layer.mock(ProjectFaviconResolver)({
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
      Layer.mock(RepositoryIdentityResolver)({ resolve: () => Effect.succeed(null) }),
      Sqlite.layerMemory,
      Settings.layerTest(),
    ),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "plans-ws-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const setupServer = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
  const policy = { snapshot: "p1", denyXhighReview: false };
  const invokeCore = vi.fn(() => Effect.die("Unexpected core call"));
  const evaluatePolicy = vi.fn<CanicodeNativeClient["Service"]["evaluatePolicy"]>(({ input }) => {
    const {
      model: requested,
      role,
      effort,
    } = input as {
      model: string;
      role: string;
      effort: string;
    };
    return Effect.succeed({
      pack: "test",
      version: "1",
      snapshot: policy.snapshot,
      result:
        role === "reviewer" &&
        (requested !== profile.model ||
          !profile.efforts.includes(effort) ||
          (policy.denyXhighReview && effort === "xhigh"))
          ? { deny: "CAPABILITY_UNSUPPORTED" }
          : {
              plan: {
                driver: "ohmypi",
                model,
                route: "primary",
                inspection: false,
                prediction: null,
              },
              prompt: "Route only",
              maxActiveLeaves: 4,
            },
    });
  });
  const layer = Plans.layer.pipe(
    Layer.provide(Routing.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Layer.mock(CanicodeNativeClient)({
          hasTransport: true,
          allowedCidrs: undefined,
          evaluatePolicy,
          invokeCore,
        }),
        Adapters.layerFromAdapters([
          {
            instanceId,
            driver: provider.driver,
            scopedProfile: Effect.succeed(profile),
            readOnlyProfile: Effect.succeed(profile),
            getCapabilities: () => Effect.die("Unexpected probe"),
            planSelectionTransition: () => Effect.die("Unexpected transition"),
            openSession: () => Effect.die("Unexpected runtime session"),
          },
        ]),
      ),
    ),
  );
  const projects = yield* ProjectService;
  const fs = yield* FileSystem.FileSystem;
  const workspaceRoot = yield* fs.makeTempDirectoryScoped();
  yield* projects.create({
    ...target,
    commandId: CommandId.make("create"),
    title: "App",
    workspaceRoot,
    defaultModelSelection: { instanceId, model, options: [{ id: "thinking", value: "high" }] },
  });
  const plans = yield* Plans.ExecutionPlansService.pipe(Effect.provide(layer));
  const handlers = group.toLayer(executionPlanHandlers(Option.some(plans)));
  return { handlers, projects, fs, workspaceRoot, policy, invokeCore, evaluatePolicy };
});

const setup = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
  const { handlers, ...fixture } = yield* setupServer(environmentId);
  const client = (scopes: readonly AuthEnvironmentScope[]) =>
    RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
    );
  const owner = yield* client(mcpClientScopes("full-access"));
  const context = yield* owner[WS_METHODS.executionPlansContext](target);
  const example = generatePlanningPrompt(context.planningPrompt).split("\nExample:\n")[1];
  assert.isDefined(example);
  const input = { ...target, source: example, sourceThreadId: ThreadId.make("proposed") };
  const request = Effect.fnUntraced(function* (requestId: string, source = input.source) {
    const check = yield* owner[WS_METHODS.executionPlansCheck]({ ...input, source });
    expect(check.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(check.bindings.map((b) => b.threadId)).toEqual(["T0", "T1", "SI1", "FINAL"]);
    return {
      ...input,
      source,
      requestId,
      expectedBindings: check.bindings,
      expectedRolesRevision: check.rolesRevision,
      expectedPolicySnapshot: check.policySnapshot,
    } satisfies ExecutionPlansPrepareInput;
  });
  return {
    owner,
    client,
    ...fixture,
    request,
    input,
  };
});
const database = base.pipe(
  Layer.provideMerge(Layer.succeed(HostProcess.Environment, { CANICODE_POLICY_PACK: "/unused" })),
);
const denied = (requiredPermission: AuthEnvironmentScope) => ({
  _tag: "EnvironmentAuthorizationError",
  requiredPermission,
});

const reviewerPin = (requestedModel: string, effort: string) => ({
  role: ModelRoleId.make("reviewer_standard"),
  pin: Pin.make([instanceId, requestedModel, effort]),
});

const seedReviewer = Effect.fnUntraced(function* (requestedModel: string, effort: string) {
  const pin = reviewerPin(requestedModel, effort);
  const repo = yield* Repository.ExecutionPlansRepository;
  yield* repo.setRoleDefaultsCas({
    ...target,
    expectedRevision: 0,
    defaults: [pin],
    updatedAt: "2026-01-01T00:00:00Z",
  });
  return pin;
});

it.live(
  "round-trips an authorized Astra xhigh reviewer through all seven RPCs and replays after reconnect",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("local");
      const { handlers, invokeCore } = yield* setupServer(environmentId);
      const requested = reviewerPin(model, "xhigh");
      const routes = RpcServer.layerHttp({
        group,
        path: "/ws",
        protocol: "websocket",
        ...WS_RPC_SERVER_OPTIONS,
      }).pipe(
        Layer.provide(handlers),
        Layer.provide(RpcAuthorization.layer(mcpClientScopes("full-access"))),
        Layer.provide(RpcSerialization.layerJson),
      );
      const server = yield* Layer.build(
        HttpRouter.serve(routes, { disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const address = Context.get(server, HttpServer.HttpServer).address;
      const url = `${HttpServer.formatAddress(address).replace(/^http/, "ws")}/ws`;
      const connect = Effect.fnUntraced(function* () {
        const protocol = yield* Layer.build(
          RpcClient.layerProtocolSocket({
            retryTransientErrors: false,
            retryPolicy: Schedule.recurs(0),
          }).pipe(
            Layer.provide(NodeSocket.layerWebSocket(url)),
            Layer.provide(RpcSerialization.layerJson),
          ),
        );
        return yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocol));
      });

      const { saved, confirm } = yield* Effect.scoped(
        Effect.gen(function* () {
          const rpc = yield* connect();
          expect(
            yield* rpc[WS_METHODS.executionPlansSetDefaults]({
              ...target,
              expectedRevision: 0,
              defaults: [requested],
            }),
          ).toEqual({ rolesRevision: 1, defaults: [requested] });
          const {
            routing,
            planningPrompt,
            environmentId: owner,
          } = yield* rpc[WS_METHODS.executionPlansContext](target);
          expect(owner).toBe(environmentId);
          expect(routing.defaults).toEqual([requested]);
          expect(routing.catalog).toMatchObject([
            { instanceId, model, reviewEfforts: ["low", "medium", "high", "xhigh"] },
          ]);
          const source = generatePlanningPrompt({
            ...planningPrompt,
            catalog: routing.catalog,
            policy: routing.defaults,
            unavailableRoles: routing.unavailableRoles,
          }).split("\nExample:\n")[1];
          assert.isDefined(source);
          const input = { ...target, source };
          const checked = yield* rpc[WS_METHODS.executionPlansCheck](input);
          expect(checked.bindings.map(({ threadId }) => threadId)).toEqual([
            "T0",
            "T1",
            "SI1",
            "FINAL",
          ]);
          for (const { review } of checked.bindings) {
            expect(review).toMatchObject({
              effort: "xhigh",
              selection: { instanceId, model, options: [{ id: "thinking", value: "xhigh" }] },
            });
          }
          const confirm = {
            ...input,
            requestId: "live",
            expectedBindings: checked.bindings,
            expectedRolesRevision: checked.rolesRevision,
            expectedPolicySnapshot: checked.policySnapshot,
          } satisfies ExecutionPlansPrepareInput;
          const { plan } = yield* rpc[WS_METHODS.executionPlansPrepare](confirm);
          assert.isNotNull(plan);
          expect(plan.source).toBe(source);
          expect(
            plan.compiled.threads.map(({ id, run, review }) => ({ threadId: id, run, review })),
          ).toEqual(checked.bindings);
          expect((yield* rpc[WS_METHODS.executionPlansList](target)).plans).toMatchObject([
            { projectId, planId: plan.planId, threadCount: 4 },
          ]);
          return { saved: plan, confirm };
        }),
      );

      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT plan_id FROM prepared_execution_plans WHERE deleted_at IS NULL`,
      ).toEqual([{ plan_id: saved.planId }]);
      const fresh = yield* connect();
      const key = { ...target, planId: saved.planId };
      const before = yield* sql`SELECT total_changes() AS writes`;
      expect((yield* fresh[WS_METHODS.executionPlansPrepare](confirm)).plan).toEqual(saved);
      expect(yield* sql`SELECT total_changes() AS writes`).toEqual(before);
      expect(yield* fresh[WS_METHODS.executionPlansGet](key)).toEqual({ plan: saved });
      expect(yield* fresh[WS_METHODS.executionPlansDelete](key)).toEqual({ deleted: true });
      expect(yield* fresh[WS_METHODS.executionPlansGet](key)).toEqual({ plan: null });
      expect(invokeCore).not.toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(database)),
);

it.effect.each(["local", "linked"])("enforces all seven RPC grants on the %s owner", (id) =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make(id);
    const { client, owner, request, input } = yield* setup(environmentId);
    const none = yield* client([]);
    const key = { ...target, planId: PlanId.make("unknown") };
    const readDenied = denied(AuthOrchestrationReadScope);
    expect(yield* Effect.flip(none[WS_METHODS.executionPlansContext](target))).toMatchObject(
      readDenied,
    );
    expect(yield* Effect.flip(none[WS_METHODS.executionPlansList](target))).toMatchObject(
      readDenied,
    );
    expect(yield* Effect.flip(none[WS_METHODS.executionPlansGet](key))).toMatchObject(readDenied);
    expect(yield* Effect.flip(none[WS_METHODS.executionPlansCheck](input))).toMatchObject(
      readDenied,
    );
    for (const access of ["read-only", "approval-required", "full-access"] as const) {
      const rpc = yield* client(mcpClientScopes(access));
      const args = yield* request(access);
      expect((yield* rpc[WS_METHODS.executionPlansContext](target)).environmentId).toBe(
        environmentId,
      );
      expect((yield* rpc[WS_METHODS.executionPlansCheck](input)).bindings).toEqual(
        args.expectedBindings,
      );
      const { plan } = yield* (access === "read-only" ? owner : rpc)[
        WS_METHODS.executionPlansPrepare
      ](args);
      assert.isNotNull(plan);
      expect(plan.compiled).toMatchObject({ environmentId, projectId });
      const saved = { ...target, planId: plan.planId };
      expect((yield* rpc[WS_METHODS.executionPlansList](target)).plans).toMatchObject([saved]);
      expect(yield* rpc[WS_METHODS.executionPlansGet](saved)).toEqual({ plan });
      if (access === "read-only") {
        expect(
          yield* Effect.flip(
            rpc[WS_METHODS.executionPlansPrepare]({ ...args, requestId: "forbidden" }),
          ),
        ).toMatchObject(denied(AuthOrchestrationOperateScope));
        expect(yield* Effect.flip(rpc[WS_METHODS.executionPlansDelete](saved))).toMatchObject(
          denied(AuthOrchestrationOperateScope),
        );
        expect(yield* owner[WS_METHODS.executionPlansGet](saved)).toEqual({ plan });
        expect((yield* owner[WS_METHODS.executionPlansList](target)).plans).toMatchObject([saved]);
      }
      if (access !== "full-access") {
        expect(
          yield* Effect.flip(rpc[WS_METHODS.executionPlansSetDefaults](defaults)),
        ).toMatchObject(denied(AuthSettingsWriteScope));
        expect((yield* owner[WS_METHODS.executionPlansContext](target)).routing.rolesRevision).toBe(
          0,
        );
      } else {
        expect(yield* rpc[WS_METHODS.executionPlansSetDefaults](defaults)).toEqual({
          rolesRevision: 1,
          defaults: defaults.defaults,
        });
        expect(
          yield* Effect.flip(rpc[WS_METHODS.executionPlansSetDefaults](defaults)),
        ).toMatchObject({ reason: "rolesRevision" });
      }
      expect(
        yield* (access === "read-only" ? owner : rpc)[WS_METHODS.executionPlansDelete](saved),
      ).toEqual({ deleted: true });
      expect(yield* rpc[WS_METHODS.executionPlansGet](saved)).toEqual({ plan: null });
    }
  }).pipe(Effect.provide(database)),
);

it.effect(
  "only writes the prepared snapshot, replays its hash and rejects stale or forged confirmations",
  () =>
    Effect.gen(function* () {
      const { owner, client, request, fs, workspaceRoot, policy, invokeCore } = yield* setup(
        EnvironmentId.make("local"),
      );
      const sql = yield* SqlClient.SqlClient;
      using core = vi.spyOn(Core, "CoreSink");
      using sink = vi.spyOn(Policy, "policySink");
      const changes = () =>
        sql<{ n: number }>`SELECT total_changes() AS n`.pipe(Effect.map((rows) => rows[0]!.n));
      const before = yield* changes();
      const args = yield* request("confirm");
      expect(yield* changes()).toBe(before);
      expect(
        yield* Effect.flip(
          owner[WS_METHODS.executionPlansPrepare]({ ...args, expectedBindings: [] }),
        ),
      ).toMatchObject({ reason: "bindings" });
      const { plan } = yield* owner[WS_METHODS.executionPlansPrepare](args);
      assert.isNotNull(plan);
      expect(
        plan.compiled.threads.map(({ id, run, review }) => ({ threadId: id, run, review })),
      ).toEqual(args.expectedBindings);
      expect(plan.compiled.waves).toEqual([["T0"], ["T1"], ["SI1"], ["FINAL"]]);
      expect(plan.sourceThreadId).toBe(args.sourceThreadId);
      const other = yield* client(mcpClientScopes("approval-required"));
      expect((yield* other[WS_METHODS.executionPlansPrepare](args)).plan).toEqual(plan);
      const conflict = yield* Effect.exit(
        other[WS_METHODS.executionPlansPrepare]({ ...args, source: args.source + "\n" }),
      );
      if (Exit.isSuccess(conflict))
        assert.fail("Accepted a different source under the same request ID");
      expect(Cause.pretty(conflict.cause)).toContain("ExecutionPlanConflict");
      expect(Cause.pretty(conflict.cause)).not.toContain("Interface integration");
      expect(yield* sql`SELECT request_hash FROM prepared_execution_plans`).toEqual([
        { request_hash: expect.stringMatching(/^[\da-f]{64}$/) },
      ]);
      policy.snapshot = "p2";
      expect(
        yield* Effect.flip(
          owner[WS_METHODS.executionPlansPrepare]({ ...args, requestId: "policy-drift" }),
        ),
      ).toMatchObject({ reason: "policySnapshot" });
      const refreshed = yield* request("defaults-drift");
      expect(yield* changes()).toBe(before + 1);
      yield* owner[WS_METHODS.executionPlansSetDefaults](defaults);
      const afterDefaults = yield* changes();
      expect(yield* Effect.flip(other[WS_METHODS.executionPlansPrepare](refreshed))).toMatchObject({
        reason: "rolesRevision",
      });
      expect((yield* other[WS_METHODS.executionPlansPrepare](args)).plan).toEqual(plan);
      expect((yield* other[WS_METHODS.executionPlansList](target)).plans).toMatchObject([
        { planId: plan.planId },
      ]);
      expect(yield* changes()).toBe(afterDefaults);
      expect(yield* fs.readDirectory(workspaceRoot)).toEqual([]);
      expect(core).not.toHaveBeenCalled();
      expect(sink).not.toHaveBeenCalled();
      expect(invokeCore).not.toHaveBeenCalled();
    }).pipe(Effect.provide(database)),
);

it.effect("blocks an active-policy denial of xhigh even when high is available", () =>
  Effect.gen(function* () {
    const { owner, policy, input, evaluatePolicy, invokeCore, fs, workspaceRoot } = yield* setup(
      EnvironmentId.make("linked"),
    );
    const pin = yield* seedReviewer(model, "xhigh");
    const approved = yield* owner[WS_METHODS.executionPlansCheck](input);
    expect(approved.bindings).toHaveLength(4);
    for (const { review } of approved.bindings) {
      expect(review).toMatchObject({ effort: "xhigh", selection: { instanceId, model } });
    }

    policy.denyXhighReview = true;
    policy.snapshot = "p2";
    evaluatePolicy.mockClear();
    const sql = yield* SqlClient.SqlClient;
    const before = yield* sql`SELECT total_changes() AS writes`;
    const { routing } = yield* owner[WS_METHODS.executionPlansContext](target);
    expect(routing.defaults).toEqual([pin]);
    expect(routing.catalog).toMatchObject([
      { instanceId, model, efforts: profile.efforts, reviewEfforts: ["low", "medium", "high"] },
    ]);
    expect(evaluatePolicy.mock.calls.map(([request]) => request.input)).toContainEqual(
      expect.objectContaining({ role: "reviewer", model, effort: "xhigh" }),
    );
    const refused = yield* owner[WS_METHODS.executionPlansCheck](input);
    expect(refused.bindings).toEqual([]);
    expect(refused.diagnostics).toContainEqual(
      expect.objectContaining({
        field: "reviewModel",
        severity: "error",
        message: expect.stringContaining("xhigh"),
      }),
    );
    const confirm = {
      ...input,
      requestId: "policy-denied",
      expectedPolicySnapshot: refused.policySnapshot,
      expectedRolesRevision: refused.rolesRevision,
      expectedBindings: refused.bindings,
    };
    const result = yield* owner[WS_METHODS.executionPlansPrepare](confirm);
    expect(result.plan).toBeNull();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ field: "reviewModel", severity: "error" }),
    );
    expect((yield* owner[WS_METHODS.executionPlansList](target)).plans).toEqual([]);
    expect(yield* sql`SELECT total_changes() AS writes`).toEqual(before);
    expect(yield* fs.readDirectory(workspaceRoot)).toEqual([]);
    expect(invokeCore).not.toHaveBeenCalled();
  }).pipe(Effect.provide(database)),
);

it.effect.each([model, "hidden-reviewer"])(
  "never substitutes high for an unavailable max reviewer on %s, including generated examples",
  (requestedModel) =>
    Effect.gen(function* () {
      const { owner, input, evaluatePolicy, request } = yield* setup(EnvironmentId.make("linked"));
      const args = yield* request("pinned");
      const pin = yield* seedReviewer(requestedModel, "max");
      const context = yield* owner[WS_METHODS.executionPlansContext](target);
      const wire = yield* decodeContext(yield* encodeContext(context));
      expect(wire.routing.catalog).toMatchObject([
        { instanceId, model, reviewEfforts: profile.efforts },
      ]);
      if (requestedModel === model) {
        expect(wire.routing.defaults).toEqual([pin]);
      } else {
        expect(JSON.stringify(wire)).not.toContain(requestedModel);
        expect(wire.routing.unavailableRoles).toEqual([{ role: pin.role, effort: "max" }]);
      }
      const prompt = generatePlanningPrompt({
        ...wire.planningPrompt,
        catalog: wire.routing.catalog,
        policy: wire.routing.defaults,
        unavailableRoles: wire.routing.unavailableRoles,
      });
      expect(prompt).toContain('blockedReviewers: [{"role":"reviewer_standard","effort":"max"}]');
      if (requestedModel !== model) expect(prompt).not.toContain(requestedModel);
      const source = prompt.split("\nExample:\n")[1];
      assert.isDefined(source);
      const check = yield* owner[WS_METHODS.executionPlansCheck]({ ...input, source });
      expect(check.bindings).toEqual([]);
      expect(check.diagnostics).toContainEqual(
        expect.objectContaining({
          severity: "error",
          field: "reviewModel",
          message: expect.stringContaining("max"),
        }),
      );
      expect(evaluatePolicy.mock.calls.map(([request]) => request.input)).not.toContainEqual(
        expect.objectContaining({ role: "reviewer", effort: "max" }),
      );
      const refused = yield* owner[WS_METHODS.executionPlansPrepare]({
        ...args,
        source,
        expectedRolesRevision: check.rolesRevision,
        expectedBindings: check.bindings,
      });
      expect(refused.plan).toBeNull();
      expect((yield* owner[WS_METHODS.executionPlansList](target)).plans).toEqual([]);
    }).pipe(Effect.provide(database)),
);

it.effect("requires concrete ownership even on the final gate before saving", () =>
  Effect.gen(function* () {
    const { owner, input } = yield* setup(EnvironmentId.make("local"));
    const source = input.source
      .replace(/(## Section E[^]*?Owned Files:\*\* )[^\n]+/, "$1None")
      .replace(/(## Section E[^]*?Files to Edit\/Create: )[^\n]+/, "$1None");
    const preview = yield* owner[WS_METHODS.executionPlansCheck]({ ...input, source });
    expect(preview.diagnostics).toContainEqual(
      expect.objectContaining({ code: "ownership", severity: "error", threadId: "FINAL" }),
    );
    const result = yield* owner[WS_METHODS.executionPlansPrepare]({
      ...input,
      source,
      requestId: "unowned",
      expectedBindings: preview.bindings,
      expectedRolesRevision: preview.rolesRevision,
      expectedPolicySnapshot: preview.policySnapshot,
    });
    expect(result.plan).toBeNull();
    expect((yield* owner[WS_METHODS.executionPlansList](target)).plans).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "retries interrupted cleanup after project deletion without duplicating the accepted event",
  () =>
    Effect.gen(function* () {
      const { owner, projects, request } = yield* setup(EnvironmentId.make("local"));
      const sql = yield* SqlClient.SqlClient;
      yield* owner[WS_METHODS.executionPlansSetDefaults](defaults);
      const { plan } = yield* owner[WS_METHODS.executionPlansPrepare](yield* request("cleanup"));
      assert.isNotNull(plan);
      const counts = () => sql`SELECT (SELECT count(*) FROM prepared_execution_plans) AS plans,
      (SELECT count(*) FROM execution_plan_role_defaults) AS roles,
      (SELECT count(*) FROM orchestration_events WHERE event_type='project.deleted') AS events`;
      const command = { ...target, commandId: CommandId.make("delete") };
      yield* sql`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON execution_plan_role_defaults BEGIN SELECT RAISE(ABORT,'busy'); END`;
      yield* Effect.exit(projects.delete(command));
      expect(yield* counts()).toEqual([{ plans: 1, roles: 1, events: 1 }]);
      yield* sql`DROP TRIGGER fail_cleanup`;
      for (let i = 0; i < 2; i++) {
        expect((yield* projects.delete(command)).deletedAt).not.toBeNull();
        expect(yield* counts()).toEqual([{ plans: 0, roles: 0, events: 1 }]);
      }
    }).pipe(Effect.provide(database)),
);
