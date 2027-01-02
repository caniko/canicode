import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  CommandId,
  EnvironmentId,
  type ExecutionPlansCheckResult,
  ModelRoleId,
  Pin,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import type { IsolationProfile } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { generatePlanningPrompt } from "@t3tools/shared/executionPlan";
import { Context, Effect, FileSystem, Layer, Option, Stream, SubscriptionRef } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RpcSerialization, RpcServer } from "effect/rpc";
import * as SqlClient from "effect/sql/SqlClient";
import { assert, expect, vi } from "vite-plus/test";

import type { ConnectionCatalogEntry } from "../../../packages/client-runtime/src/connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../../../packages/client-runtime/src/connection/model.ts";
import { EnvironmentRegistry } from "../../../packages/client-runtime/src/connection/registry.ts";
import { EnvironmentSupervisor } from "../../../packages/client-runtime/src/connection/supervisor.ts";
import * as RpcSession from "../../../packages/client-runtime/src/rpc/session.ts";
import {
  checkExecutionPlanBindingsCommand,
  deletePreparedExecutionPlanCommand,
  executionPlanContextQueryAtomFamily,
  prepareExecutionPlanCommand,
  preparedExecutionPlanQueryAtomFamily,
  preparedExecutionPlansQueryAtomFamily,
  setExecutionPlanRoleDefaultsCommand,
} from "../../../packages/client-runtime/src/state/executionPlans.ts";
import { awaitAtomResult } from "../../../packages/client-runtime/src/state/runtime.ts";
import { createEnvironmentSessionAtoms } from "../../../packages/client-runtime/src/state/session.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ServerConfig from "./config.ts";
import * as Routing from "./executionPlans/Routing.ts";
import * as Plans from "./executionPlans/Service.ts";
import { CanicodeNativeClient } from "./native/CanicodeNativeClient.ts";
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

// The client registry checks for HTTPS even in Node. Keep the server project free of lib.dom.
declare global {
  var location: Pick<URL, "protocol"> | undefined;
}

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
  efforts: ["high", "xhigh"],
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
const environmentId = EnvironmentId.make("local");
const project = { environmentId, input: target };
const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthSettingsWriteScope];
const reviewer = (effort: string) => ({
  role: ModelRoleId.make("reviewer_standard"),
  pin: Pin.make([instanceId, model, effort]),
});
const database = Layer.merge(Runtime.layerProjectService, Repository.layer).pipe(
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
  Layer.provideMerge(Layer.succeed(HostProcess.Environment, { CANICODE_POLICY_PACK: "/unused" })),
);

const serve = Effect.fnUntraced(function* () {
  const invokeCore = vi.fn(() => Effect.die("Unexpected core call"));
  const evaluatePolicy: CanicodeNativeClient["Service"]["evaluatePolicy"] = ({ input }) => {
    const { role, effort } = input as { role: string; effort: string };
    return Effect.succeed({
      pack: "test",
      version: "1",
      snapshot: "deny-xhigh-review",
      result:
        role === "reviewer" && effort === "xhigh"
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
  };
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
  const routes = RpcServer.layerHttp({
    group,
    path: "/ws",
    protocol: "websocket",
    ...WS_RPC_SERVER_OPTIONS,
  }).pipe(
    Layer.provide(handlers),
    Layer.provide(RpcAuthorization.layer(scopes)),
    Layer.provide(RpcSerialization.layerJson),
  );
  const server = yield* Layer.build(
    HttpRouter.serve(routes, { disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const address = Context.get(server, HttpServer.HttpServer).address;
  return { httpBaseUrl: HttpServer.formatAddress(address), invokeCore, workspaceRoot };
});

const connect = Effect.fnUntraced(function* (httpBaseUrl: string) {
  const wsBaseUrl = httpBaseUrl.replace(/^http/, "ws");
  const label = "Loopback";
  const factory = yield* RpcSession.make().pipe(
    Effect.provide(NodeSocket.layerWebSocketConstructor),
  );
  const connection: PreparedConnection = {
    environmentId,
    label,
    httpBaseUrl,
    socketUrl: wsBaseUrl + "/ws",
    httpAuthorization: null,
    target: PrimaryConnectionTarget.make({ environmentId, label, httpBaseUrl, wsBaseUrl }),
    descriptor: {
      environmentId,
      label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: false },
    },
  };
  const socket = yield* factory.connect(connection);
  const state: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
    generation: 1,
  };
  const supervisor = yield* Layer.build(
    Layer.mock(EnvironmentSupervisor)({
      target: connection.target,
      prepared: yield* SubscriptionRef.make(Option.some(connection)),
      session: yield* SubscriptionRef.make(Option.some(socket)),
      state: yield* SubscriptionRef.make(state),
    }),
  );
  const runtime = Atom.runtime(
    Layer.mock(EnvironmentRegistry)({
      entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
        new Map([
          [environmentId, { target: connection.target, profile: Option.none(), enabled: true }],
        ]),
      ),
      networkStatus: yield* SubscriptionRef.make(state.network),
      stateChanges: () => Stream.succeed(state),
      state: () => Effect.succeed(state),
      runStream: (_, stream) => Stream.provide(stream, supervisor),
      followStream: (_, stream) => Stream.provide(stream, supervisor),
      run: (id, effect) => {
        expect(id).toBe(environmentId);
        return Effect.provide(effect, supervisor);
      },
    }),
  );
  const session = createEnvironmentSessionAtoms(runtime).sessionStateAtom(environmentId);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        session,
        AsyncResult.success({
          authenticated: true,
          scopes,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "test",
          },
        }),
      ),
    ],
  });
  registry.mount(session);
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { runtime, registry };
});

it.live(
  "keeps denied xhigh visible until explicit remapping and reads the saved plan on a fresh socket",
  () =>
    Effect.gen(function* () {
      const { httpBaseUrl, invokeCore, workspaceRoot } = yield* serve();
      const repo = yield* Repository.ExecutionPlansRepository;
      yield* repo.setRoleDefaultsCas({
        ...target,
        expectedRevision: 0,
        defaults: [reviewer("xhigh")],
        updatedAt: "2026-01-01T00:00:00Z",
      });
      const sql = yield* SqlClient.SqlClient;
      const before = yield* sql`SELECT total_changes() AS writes`;
      const saved = yield* Effect.scoped(
        Effect.gen(function* () {
          const { runtime, registry } = yield* connect(httpBaseUrl);
          const { routing, planningPrompt } = yield* awaitAtomResult(
            registry,
            executionPlanContextQueryAtomFamily(runtime)(project),
          );
          expect(routing.defaults).toEqual([reviewer("xhigh")]);
          expect(routing.catalog).toMatchObject([{ instanceId, model, reviewEfforts: ["high"] }]);
          const prompt = generatePlanningPrompt({
            ...planningPrompt,
            catalog: routing.catalog,
            policy: routing.defaults,
            unavailableRoles: routing.unavailableRoles,
          });
          expect(prompt).toContain(
            'blockedReviewers: [{"role":"reviewer_standard","effort":"xhigh"}]',
          );
          const source = prompt.split("\nExample:\n")[1];
          assert.isDefined(source);
          const input = { ...target, source };
          const check = () =>
            checkExecutionPlanBindingsCommand(runtime).run(registry, { environmentId, input });
          const prepare = (checked: ExecutionPlansCheckResult, requestId: string) =>
            prepareExecutionPlanCommand(runtime).run(registry, {
              environmentId,
              input: {
                ...input,
                requestId,
                expectedBindings: checked.bindings,
                expectedRolesRevision: checked.rolesRevision,
                expectedPolicySnapshot: checked.policySnapshot,
              },
            });
          const blocked = yield* check();
          const denial = expect.objectContaining({
            field: "reviewModel",
            severity: "error",
            message: expect.stringContaining("xhigh"),
          });
          expect(blocked.bindings).toEqual([]);
          expect(blocked.diagnostics).toContainEqual(denial);
          const refused = yield* prepare(blocked, "denied");
          expect(refused.plan).toBeNull();
          expect(refused.diagnostics).toContainEqual(denial);
          expect(yield* sql`SELECT total_changes() AS writes`).toEqual(before);

          yield* setExecutionPlanRoleDefaultsCommand(runtime).run(registry, {
            environmentId,
            input: {
              ...target,
              expectedRevision: blocked.rolesRevision,
              defaults: [reviewer("high")],
            },
          });
          const approved = yield* check();
          expect(approved.bindings.map((b) => b.threadId)).toEqual(["T0", "T1", "SI1", "FINAL"]);
          for (const { review } of approved.bindings) {
            expect(review).toMatchObject({ effort: "high", selection: { instanceId, model } });
          }
          const { plan } = yield* prepare(approved, "remapped");
          assert.isNotNull(plan);
          expect(plan.source).toBe(source);
          expect(
            plan.compiled.threads.map(({ id, run, review }) => ({ threadId: id, run, review })),
          ).toEqual(approved.bindings);
          const list = yield* awaitAtomResult(
            registry,
            preparedExecutionPlansQueryAtomFamily(runtime)(project),
          );
          expect(list.plans).toMatchObject([{ projectId, planId: plan.planId, threadCount: 4 }]);
          return plan;
        }),
      );
      const active = () =>
        sql`SELECT plan_id FROM prepared_execution_plans WHERE deleted_at IS NULL`;
      expect(yield* active()).toEqual([{ plan_id: saved.planId }]);
      const { runtime, registry } = yield* connect(httpBaseUrl);
      const key = { environmentId, input: { ...target, planId: saved.planId } };
      const detail = preparedExecutionPlanQueryAtomFamily(runtime)(key);
      expect(yield* awaitAtomResult(registry, detail)).toEqual({ plan: saved });
      expect(yield* deletePreparedExecutionPlanCommand(runtime).run(registry, key)).toEqual({
        deleted: true,
      });
      expect(yield* awaitAtomResult(registry, detail)).toEqual({ plan: null });
      expect(yield* active()).toEqual([]);
      expect(invokeCore).not.toHaveBeenCalled();
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.readDirectory(workspaceRoot)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(database)),
);
